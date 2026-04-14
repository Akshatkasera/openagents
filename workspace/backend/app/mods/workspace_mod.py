# -*- coding: utf-8 -*-
"""
mod/workspace — session routing, presence tracking, delegation.

Transform mod (priority 50). Handles workspace-specific event processing:
- Agent join/leave/ping → update WorkspaceMember
- Channel create/join/leave → manage Channel + ChannelMember rows
- Message posted by human → route to channel master
- Message posted by agent → LLM router decides next speaker or stop

Expects context.extra to contain:
  - db: SQLAlchemy Session
  - workspace: Workspace ORM object
"""

import copy
import logging
import os
import re
from datetime import datetime, timezone
from typing import List, Optional

from sqlalchemy import select

from nativeagents.core.onm_events import Event, WorkspaceEventTypes
from nativeagents.core.onm_mods import PipelineContext, TransformMod

logger = logging.getLogger(__name__)

# Lazy-initialized LLM client for the router
_llm_client = None
_llm_provider = None
_STOP_PATTERNS = (
    "stop",
    "stop discussion",
    "stop discussing",
    "stop agents",
    "pause discussion",
    "halt discussion",
    "end discussion",
    "end session",
)
_CODING_PATTERNS = (
    "code", "coding", "implement", "implementation", "function", "class",
    "bug", "fix", "debug", "refactor", "api", "endpoint", "sql", "database",
    "frontend", "backend", "javascript", "typescript", "python", "react",
    "node", "error", "stack trace", "compile", "test case",
)
_RESEARCH_PATTERNS = (
    "research", "summarize", "summary", "compare", "analysis", "analyze",
    "explain", "explore", "brainstorm", "pros and cons", "document",
    "writeup", "report", "investigate",
)
_REASONING_PATTERNS = (
    "reason", "why", "logic", "math", "decide", "decision", "tradeoff",
    "plan", "strategy", "approach", "root cause", "diagnose", "choose",
)
_SEQUENTIAL_ROLE_ORDER = {
    "coding": ["coder", "thinker", "reasoner", "other"],
    "research": ["thinker", "coder", "reasoner", "other"],
    "reasoning": ["reasoner", "thinker", "coder", "other"],
}
_OPTION_STYLE_PATTERNS = (
    "logo", "brand", "branding", "design", "concept", "concepts", "idea",
    "ideas", "direction", "directions", "option", "options", "choose",
    "choice", "best", "which", "brainstorm", "name", "tagline",
)
_ANALYSIS_STYLE_PATTERNS = (
    "explain", "summary", "summarize", "analysis", "analyze", "report",
    "investigate", "compare", "comparison", "pros and cons",
)
_MAX_ORCHESTRATION_RESPONSES = 12


class WorkspaceMod(TransformMod):
    """Workspace-specific event processing."""
    name = "workspace"
    intercepts: List[str] = []  # Match all events — we dispatch internally
    priority = 50

    async def process(self, event: Event, context: PipelineContext) -> Optional[Event]:
        handler = _HANDLERS.get(event.type)
        if handler:
            return await handler(event, context)
        # Pass through unhandled event types unchanged
        return event


# ---------------------------------------------------------------------------
# Per-type handlers
# ---------------------------------------------------------------------------

async def _handle_agent_join(event: Event, ctx: PipelineContext) -> Optional[Event]:
    """network.agent.join → upsert WorkspaceMember, set online."""
    from app.models import WorkspaceMember

    db = ctx.extra["db"]
    workspace = ctx.extra["workspace"]
    agent_name = event.payload.get("agent_name") if event.payload else None
    if not agent_name:
        logger.warning("workspace_mod: agent.join missing agent_name in payload")
        return None

    existing = db.execute(
        select(WorkspaceMember).where(
            WorkspaceMember.workspace_id == workspace.id,
            WorkspaceMember.agent_name == agent_name,
        )
    ).scalar_one_or_none()

    now = datetime.now(timezone.utc)

    agent_type = event.payload.get("agent_type") if event.payload else None
    server_host = event.payload.get("server_host") if event.payload else None
    working_dir = event.payload.get("working_dir") if event.payload else None

    if existing:
        existing.status = "online"
        existing.last_heartbeat = now
        if agent_type and not existing.agent_type:
            existing.agent_type = agent_type
        if server_host:
            existing.server_host = server_host
        if working_dir:
            existing.working_dir = working_dir
    else:
        role = event.payload.get("role", "member")
        member = WorkspaceMember(
            workspace_id=workspace.id,
            agent_name=agent_name,
            role=role,
            agent_type=agent_type,
            server_host=server_host,
            working_dir=working_dir,
            status="online",
            last_heartbeat=now,
        )
        db.add(member)

    workspace.last_activity_at = now
    db.flush()

    # Enrich event metadata with resolved info
    event.metadata["role"] = existing.role if existing else event.payload.get("role", "member")
    event.metadata["network_id"] = str(workspace.id)
    return event


async def _handle_agent_leave(event: Event, ctx: PipelineContext) -> Optional[Event]:
    """network.agent.leave → set member offline."""
    from app.models import WorkspaceMember

    db = ctx.extra["db"]
    workspace = ctx.extra["workspace"]
    agent_name = event.payload.get("agent_name") if event.payload else None
    if not agent_name:
        return None

    member = db.execute(
        select(WorkspaceMember).where(
            WorkspaceMember.workspace_id == workspace.id,
            WorkspaceMember.agent_name == agent_name,
        )
    ).scalar_one_or_none()

    if not member:
        return None

    member.status = "offline"
    db.flush()
    return event


async def _handle_agent_remove(event: Event, ctx: PipelineContext) -> Optional[Event]:
    """network.agent.remove → delete WorkspaceMember, reassign master if needed."""
    from app.models import Channel, WorkspaceMember

    db = ctx.extra["db"]
    workspace = ctx.extra["workspace"]
    agent_name = event.payload.get("agent_name") if event.payload else None
    if not agent_name:
        logger.warning("workspace_mod: agent.remove missing agent_name in payload")
        return None

    member = db.execute(
        select(WorkspaceMember).where(
            WorkspaceMember.workspace_id == workspace.id,
            WorkspaceMember.agent_name == agent_name,
        )
    ).scalar_one_or_none()

    if not member:
        return None

    was_master = member.role == "master"
    db.delete(member)
    db.flush()

    new_master_name = None

    # If removed agent was master, promote the next available agent
    if was_master:
        next_master = db.execute(
            select(WorkspaceMember).where(
                WorkspaceMember.workspace_id == workspace.id,
            ).order_by(WorkspaceMember.joined_at.asc())
        ).scalar_one_or_none()

        if next_master:
            next_master.role = "master"
            new_master_name = next_master.agent_name
            db.flush()

    # Reassign channel masters: any channel where removed agent was master
    channels = db.execute(
        select(Channel).where(
            Channel.workspace_id == workspace.id,
            Channel.master_agent == agent_name,
        )
    ).scalars().all()

    for ch in channels:
        ch.master_agent = new_master_name
    db.flush()

    event.metadata["removed_agent"] = agent_name
    if new_master_name:
        event.metadata["new_master"] = new_master_name
    return event


async def _handle_ping(event: Event, ctx: PipelineContext) -> Optional[Event]:
    """network.ping → update heartbeat timestamp."""
    from app.models import WorkspaceMember

    db = ctx.extra["db"]
    workspace = ctx.extra["workspace"]
    agent_name = event.payload.get("agent_name") if event.payload else None
    if not agent_name:
        return None

    member = db.execute(
        select(WorkspaceMember).where(
            WorkspaceMember.workspace_id == workspace.id,
            WorkspaceMember.agent_name == agent_name,
        )
    ).scalar_one_or_none()

    if not member:
        return None

    now = datetime.now(timezone.utc)
    member.status = "online"
    member.last_heartbeat = now
    db.flush()
    return event


async def _handle_channel_create(event: Event, ctx: PipelineContext) -> Optional[Event]:
    """network.channel.create → create Channel + initial ChannelMember rows."""
    from app.models import Channel, ChannelMember

    db = ctx.extra["db"]
    workspace = ctx.extra["workspace"]
    event.metadata = dict(event.metadata or {})
    payload = event.payload or {}

    channel = Channel(
        workspace_id=workspace.id,
        name=payload.get("name", f"channel-{event.id[:8]}"),
        title=payload.get("title"),
        created_by=event.source,
        master_agent=payload.get("master"),
        resume_from=payload.get("resume_from"),
        status="active",
    )
    db.add(channel)
    db.flush()  # get channel.id

    # Add initial participants
    participants = payload.get("participants", [])
    for agent_name in participants:
        db.add(ChannelMember(channel_id=channel.id, agent_name=agent_name))

    db.flush()

    # Enrich event with created channel info
    event.metadata["channel_id"] = str(channel.id)
    event.metadata["channel_name"] = channel.name
    event.target = f"channel/{channel.name}"
    return event


async def _handle_channel_join(event: Event, ctx: PipelineContext) -> Optional[Event]:
    """network.channel.join → add ChannelMember."""
    from app.models import Channel, ChannelMember

    db = ctx.extra["db"]
    workspace = ctx.extra["workspace"]
    payload = event.payload or {}
    channel_name = payload.get("channel")
    agent_name = payload.get("agent_name")
    if not channel_name or not agent_name:
        return None

    channel = db.execute(
        select(Channel).where(
            Channel.workspace_id == workspace.id,
            Channel.name == channel_name,
        )
    ).scalar_one_or_none()
    if not channel:
        return None

    # Check if already a member
    existing = db.execute(
        select(ChannelMember).where(
            ChannelMember.channel_id == channel.id,
            ChannelMember.agent_name == agent_name,
        )
    ).scalar_one_or_none()

    if not existing:
        db.add(ChannelMember(channel_id=channel.id, agent_name=agent_name))
        # Auto-promote first agent to channel master if none set
        if not channel.master_agent:
            channel.master_agent = agent_name
        db.flush()

    return event


async def _handle_channel_leave(event: Event, ctx: PipelineContext) -> Optional[Event]:
    """network.channel.leave → remove ChannelMember."""
    from app.models import Channel, ChannelMember

    db = ctx.extra["db"]
    workspace = ctx.extra["workspace"]
    payload = event.payload or {}
    channel_name = payload.get("channel")
    agent_name = payload.get("agent_name")
    if not channel_name or not agent_name:
        return None

    channel = db.execute(
        select(Channel).where(
            Channel.workspace_id == workspace.id,
            Channel.name == channel_name,
        )
    ).scalar_one_or_none()
    if not channel:
        return None

    member = db.execute(
        select(ChannelMember).where(
            ChannelMember.channel_id == channel.id,
            ChannelMember.agent_name == agent_name,
        )
    ).scalar_one_or_none()

    if member:
        db.delete(member)
        db.flush()

    return event


def _extract_mentions(content: str, known_agents: List[str]) -> List[str]:
    """Parse @agent-name mentions from message text, validated against known agents."""
    if not content or not known_agents:
        return []
    # Match @word patterns (agent names are alphanumeric + hyphens)
    raw_mentions = re.findall(r"@([\w-]+)", content)
    # Only return mentions that match actual workspace members
    known_set = set(known_agents)
    return [m for m in raw_mentions if m in known_set]


def _extract_leading_mention(content: str, known_agents: List[str]) -> Optional[str]:
    """Return the agent name if the message starts with @agent-name, else None."""
    if not content or not known_agents:
        return None
    m = re.match(r"^\s*@([\w-]+)", content)
    if m and m.group(1) in set(known_agents):
        return m.group(1)
    return None


def _fallback_targets(event, channel, mentions: List[str]) -> List[str]:
    """Determine target agents when LLM router is unavailable.

    Priority: explicit @mentions → master (for human/member msgs) → all participants.
    """
    if mentions:
        return [mentions[0]]
    if channel.master_agent:
        if event.source.startswith("nativeagents:"):
            sender = event.source[len("nativeagents:"):]
            # Master's own messages: no self-trigger
            if sender == channel.master_agent:
                return []
        return [channel.master_agent]
    # No master — target the first participant
    participants = [p.agent_name for p in (channel.participants or [])]
    return [participants[0]] if participants else []


def _is_user_stop_request(event: Event) -> bool:
    if not event.source.startswith("human:"):
        return False
    content = ((event.payload or {}).get("content") or "").strip().lower()
    if not content:
        return False
    return any(content.startswith(pattern) for pattern in _STOP_PATTERNS)


def _mentioned_targets(mentions: List[str], sender: Optional[str] = None) -> List[str]:
    for agent_name in mentions:
        if agent_name != sender:
            return [agent_name]
    return []


def _normalize_agent_specialty(agent_name: str, agent_type: Optional[str]) -> str:
    source = f"{agent_name} {agent_type or ''}".lower()
    if "coder" in source or "code" in source:
        return "coder"
    if "thinker" in source or "review" in source or "critic" in source or "research" in source or "synth" in source:
        return "thinker"
    if "reasoner" in source or "reason" in source or "logic" in source:
        return "reasoner"
    return "other"


def _classify_task_type(content: str) -> str:
    text = (content or "").lower()
    if any(token in text for token in _CODING_PATTERNS):
        return "coding"
    if any(token in text for token in _RESEARCH_PATTERNS):
        return "research"
    if any(token in text for token in _REASONING_PATTERNS):
        return "reasoning"
    return "reasoning"


def _strip_output_format_section(prompt: str) -> str:
    if not prompt:
        return ""
    return re.split(r"\boutput\s+format\b\s*:", prompt, maxsplit=1, flags=re.I)[0]


def _infer_collaboration_style(prompt: str, task_type: str) -> str:
    text = (prompt or "").lower()
    if task_type == "coding":
        return "implementation"
    if any(token in text for token in _OPTION_STYLE_PATTERNS):
        return "options"
    if any(token in text for token in _ANALYSIS_STYLE_PATTERNS):
        return "analysis"
    return "direct"


def _participant_members(channel, db, workspace):
    from app.models import WorkspaceMember

    participant_names = [p.agent_name for p in (channel.participants or [])]
    if not participant_names:
        return {}

    return {
        m.agent_name: m for m in db.execute(
            select(WorkspaceMember).where(
                WorkspaceMember.workspace_id == workspace.id,
                WorkspaceMember.agent_name.in_(participant_names),
            )
        ).scalars().all()
    }


def _extract_explicit_role_sequence(prompt: str, participant_names: List[str], members: dict) -> List[str]:
    """Honor explicit role ordering like 'Reasoner: ... Thinker: ... Reasoner: ...'."""
    if not prompt:
        return []

    prompt = _strip_output_format_section(prompt)

    role_mentions = [
        match.group(1).lower()
        for match in re.finditer(r"^\s*(reasoner|thinker|coder)\b\s*:", prompt, flags=re.I | re.M)
    ]
    if len(role_mentions) < 2:
        ordered_roles = []
        ordinal_map = {
            "first": 0,
            "1st": 0,
            "second": 1,
            "2nd": 1,
            "third": 2,
            "3rd": 2,
        }
        for match in re.finditer(
            r"\b(reasoner|thinker|coder)\b.*?\b(?:repl(?:y|ies)|go(?:es)?)\b.*?\b(first|1st|second|2nd|third|3rd)\b",
            prompt,
            flags=re.I | re.S,
        ):
            role = match.group(1).lower()
            ordinal = ordinal_map.get(match.group(2).lower())
            if ordinal is not None:
                ordered_roles.append((ordinal, role))
        if ordered_roles:
            role_mentions = [role for _, role in sorted(ordered_roles, key=lambda item: item[0])]
        else:
            return []

    role_to_agent = {}
    for role in ("reasoner", "thinker", "coder"):
        role_to_agent[role] = next((
            name for name in participant_names
            if _normalize_agent_specialty(name, getattr(members.get(name), "agent_type", None)) == role
        ), None)

    sequence = []
    for role in role_mentions:
        agent_name = role_to_agent.get(role)
        if agent_name and agent_name in participant_names:
            sequence.append(agent_name)

    return sequence if len(sequence) >= 2 else []


def _normalize_orchestration(orchestration: Optional[dict]) -> Optional[dict]:
    if not isinstance(orchestration, dict) or orchestration.get("mode") != "sequential_pipeline":
        return None

    sequence = [name for name in orchestration.get("sequence", []) if name]
    if not sequence:
        return None

    completed = [
        item for item in (orchestration.get("completed") or [])
        if isinstance(item, dict) and item.get("agent")
    ]
    if len(completed) > _MAX_ORCHESTRATION_RESPONSES:
        completed = completed[-_MAX_ORCHESTRATION_RESPONSES:]

    try:
        current_step = int(orchestration.get("current_step"))
    except (TypeError, ValueError):
        current_step = len(completed)

    orchestration["sequence"] = sequence
    orchestration["completed"] = completed
    steps = [
        item for item in (orchestration.get("steps") or [])
        if isinstance(item, dict) and item.get("agent")
    ]
    if steps:
        orchestration["steps"] = steps
    orchestration["current_step"] = max(0, min(current_step, len(sequence)))
    if not orchestration.get("status"):
        orchestration["status"] = "active"
    return orchestration


def _make_run_id() -> str:
    return f"run-{int(datetime.now(timezone.utc).timestamp() * 1000)}-{os.urandom(3).hex()}"


def _summarize_text(value: str, limit: int = 240) -> str:
    text = (value or "").strip()
    if len(text) <= limit:
        return text
    return text[: limit - 3].rstrip() + "..."


def _build_task_graph(prompt: str, task_type: str) -> list[dict]:
    return [{
        "task_id": "task-root",
        "title": _summarize_text(prompt, 80) or "Primary task",
        "kind": task_type,
        "dependencies": [],
        "status": "ready",
    }]


def _pick_agent_for_roles(
    participant_names: List[str],
    members: dict,
    preferred_roles: List[str],
    avoid: Optional[set[str]] = None,
) -> Optional[str]:
    avoid = avoid or set()
    with_preference = [
        name for name in participant_names
        if name not in avoid
        and _normalize_agent_specialty(name, getattr(members.get(name), "agent_type", None)) in preferred_roles
    ]
    if with_preference:
        with_preference.sort(
            key=lambda name: preferred_roles.index(
                _normalize_agent_specialty(name, getattr(members.get(name), "agent_type", None))
            )
        )
        return with_preference[0]

    for name in participant_names:
        if name not in avoid:
            return name
    return participant_names[0] if participant_names else None


def _assign_collaboration_roles(participant_names: List[str], members: dict, task_type: str) -> dict:
    worker_pref = {
        "coding": ["coder", "thinker", "reasoner", "other"],
        "research": ["thinker", "reasoner", "coder", "other"],
        "reasoning": ["reasoner", "thinker", "coder", "other"],
    }.get(task_type, ["reasoner", "thinker", "coder", "other"])

    planner = _pick_agent_for_roles(participant_names, members, ["reasoner", "thinker", "coder", "other"])
    worker = _pick_agent_for_roles(participant_names, members, worker_pref, avoid={planner} if planner else None)
    critic = _pick_agent_for_roles(participant_names, members, ["thinker", "reasoner", "coder", "other"], avoid={worker} if worker else None)
    synthesizer = _pick_agent_for_roles(participant_names, members, ["reasoner", "thinker", "coder", "other"])

    return {
        "planner": planner,
        "executor": worker,
        "critic": critic,
        "synthesizer": synthesizer,
    }


def _build_stage_output_contract(stage_role: str, style: str, task_type: str) -> str:
    if style == "direct":
        if stage_role == "planner":
            return (
                "Answer:\n"
                "<a direct concise answer to the user task>\n"
                "Key Points:\n"
                "- <essential supporting point>"
            )
        if stage_role == "planner_executor":
            return (
                "Answer:\n"
                "<a direct concise answer to the user task>\n"
                "Key Points:\n"
                "- <essential supporting point>\n"
                "Checks:\n"
                "- <one fact or assumption checked>"
            )
        if stage_role == "executor":
            return (
                "Improved Answer:\n"
                "<a better direct answer that fixes gaps>\n"
                "Corrections:\n"
                "- <what was added, corrected, or clarified>"
            )
        if stage_role == "critic":
            return (
                "Verdict: pass | needs_revision\n"
                "Confidence: <0.00-1.00>\n"
                "Issues:\n"
                "- [high|medium|low] <issue>\n"
                "Suggestions:\n"
                "- <specific fix>"
            )
        if stage_role == "critic_final":
            return (
                "Verdict: pass | needs_revision\n"
                "Confidence: <0.00-1.00>\n"
                "Issues:\n"
                "- [high|medium|low] <issue>\n"
                "Suggestions:\n"
                "- <specific fix>\n"
                "If Verdict is pass, also include:\n"
                "Final:\n"
                "<a direct concise final answer for the user>"
            )
        return (
            "Final:\n"
            "<a direct concise final answer for the user>\n"
            "Checks Addressed:\n"
            "- <how the review feedback was handled>"
        )

    if style == "options":
        if stage_role == "planner":
            return (
                "Options:\n"
                "1. <option 1>\n"
                "2. <option 2>\n"
                "3. <option 3>"
            )
        if stage_role == "planner_executor":
            return (
                "Options:\n"
                "1. <option 1>\n"
                "2. <option 2>\n"
                "3. <option 3>\n"
                "Notes:\n"
                "- <how they differ>"
            )
        if stage_role == "executor":
            return (
                "Critique:\n"
                "1. Weakness: <issue> Improvement: <better version>\n"
                "2. Weakness: <issue> Improvement: <better version>\n"
                "3. Weakness: <issue> Improvement: <better version>"
            )

    if stage_role == "planner":
        return (
            "Plan Summary: <1-2 sentences>\n"
            "Subtasks:\n"
            "- <task or step>\n"
            "Approach:\n"
            "- <key decisions or pseudocode>\n"
            "Success Checks:\n"
            "- <what must be true>"
        )

    if stage_role == "planner_executor":
        return (
            "Plan Summary: <1-2 sentences>\n"
            "Approach:\n"
            "- <key decisions>\n"
            "Draft:\n"
            "<the first full draft or implementation>\n"
            "Checks:\n"
            "- <key validation points>"
        )

    if stage_role == "executor":
        return (
            "Draft:\n"
            "<the main draft, implementation, or answer>\n"
            "Checks:\n"
            "- <key validation points or assumptions>"
        )

    if stage_role == "critic":
        return (
            "Verdict: pass | needs_revision\n"
            "Confidence: <0.00-1.00>\n"
            "Issues:\n"
            "- [high|medium|low] <issue>\n"
            "Suggestions:\n"
            "- <specific fix>"
        )

    if stage_role == "critic_final":
        return (
            "Verdict: pass | needs_revision\n"
            "Confidence: <0.00-1.00>\n"
            "Issues:\n"
            "- [high|medium|low] <issue>\n"
            "Suggestions:\n"
            "- <specific fix>\n"
            "If Verdict is pass, also include:\n"
            "Final:\n"
            "<the final user-facing answer>"
        )

    return (
        "Final:\n"
        "<the final user-facing answer>\n"
        "Checks Addressed:\n"
        "- <how the review feedback was handled>"
    )


def _build_stage_task(stage_role: str, agent_role: str, style: str, task_type: str) -> str:
    if style == "direct":
        if stage_role == "planner":
            return (
                "Act as the first responder. Answer the user task directly and concisely. "
                "Do not talk about planning, subtasks, workflow, or sources unless the user asked for them."
            )
        if stage_role == "planner_executor":
            return (
                "Act as the first responder and drafter. Answer the user task directly and concretely. "
                "Do not talk about planning, subtasks, or workflow."
            )
        if stage_role == "executor":
            return (
                "Act as the improver. Take the current answer, fix what is weak or missing, and return a better direct answer. "
                "Do not repeat the earlier answer verbatim and do not talk about planning."
            )
        if stage_role == "critic":
            return (
                "Act as the reviewer. Check whether the current answer is correct, complete, and concise. "
                "Return a strict verdict, confidence, issues, and specific suggestions. Do not rewrite the full answer."
            )
        if stage_role == "critic_final":
            return (
                "Act as the final reviewer and finisher. Check whether the current answer is good enough. "
                "If yes, return Verdict: pass and include a direct Final answer for the user. "
                "If not, return Verdict: needs_revision with issues and suggestions."
            )
        return (
            "Act as the synthesizer. Merge the best parts of the current answer and review feedback into one direct final answer."
        )

    if style == "options":
        if stage_role == "planner":
            return (
                "Act as the option generator. Give exactly three concrete options or concepts for the user task. "
                "Do not talk about planning or workflow."
            )
        if stage_role == "planner_executor":
            return (
                "Act as the option generator. Give exactly three concrete options or concepts, then briefly distinguish them. "
                "Do not talk about planning or workflow."
            )
        if stage_role == "executor":
            return (
                "Act as the reviewer-improver. Critique the three options one by one and improve them. "
                "Focus on weaknesses and better versions, not praise."
            )

    if stage_role == "planner":
        return (
            "Act as the planner. Break the user task into a concise execution plan, identify dependencies, "
            "and define success checks. Do not write the final answer yet."
        )

    if stage_role == "planner_executor":
        return (
            "Act as both planner and first executor. Create a concise plan, then produce the first strong draft "
            "for the user task using that plan."
        )

    if stage_role == "executor":
        if task_type == "coding" or agent_role == "coder":
            return (
                "Act as the executor. Use the planner output to produce the implementation draft. "
                "Be concrete, practical, and ready for review."
            )
        return (
            "Act as the executor. Use the planner output to produce the first full draft answer for the user task."
        )

    if stage_role == "critic":
        return (
            "Act as the critic. Review the latest draft against the user task and the plan. "
            "Return a strict verdict, confidence, issues, and specific suggestions. "
            "Do not rewrite the full answer."
        )

    if stage_role == "critic_final":
        return (
            "Act as the critic and final quality gate. Review the latest draft against the user task and the plan. "
            "If it is good enough, return Verdict: pass and include the Final answer. "
            "If not, return Verdict: needs_revision with issues and suggestions."
        )

    return (
        "Act as the synthesizer. Merge the plan, draft, and review feedback into one coherent final answer for the user."
    )


def _stage_generation_hints(stage_role: str) -> dict:
    if stage_role in ("planner", "critic"):
        return {"max_tokens": 320, "temperature": 0.2}
    if stage_role == "critic_final":
        return {"max_tokens": 420, "temperature": 0.2}
    if stage_role == "executor":
        return {"max_tokens": 640, "temperature": 0.25}
    if stage_role == "planner_executor":
        return {"max_tokens": 720, "temperature": 0.25}
    return {"max_tokens": 480, "temperature": 0.2}


def _build_initial_state_store(prompt: str, task_type: str) -> dict:
    return {
        "tasks": {
            "task-root": {
                "task_id": "task-root",
                "prompt": prompt,
                "task_type": task_type,
                "status": "planning",
                "plan": None,
                "draft": None,
                "reviews": [],
                "final": None,
                "iterations": 0,
            }
        }
    }


def _append_bus_message(orchestration: dict, entry: dict) -> None:
    bus = orchestration.setdefault("bus", [])
    bus.append(entry)
    if len(bus) > 24:
        orchestration["bus"] = bus[-24:]


def _build_pipeline_steps(participant_names: List[str], task_type: str, prompt: str, members: dict) -> tuple[list[dict], dict]:
    style = _infer_collaboration_style(prompt, task_type)
    assignments = _assign_collaboration_roles(participant_names, members, task_type)
    stages = [
        {"stage_role": "planner", "agent": assignments["planner"]},
        {"stage_role": "executor", "agent": assignments["executor"]},
    ]

    if assignments["critic"] == assignments["synthesizer"]:
        stages.append({"stage_role": "critic_final", "agent": assignments["critic"]})
    else:
        stages.append({"stage_role": "critic", "agent": assignments["critic"]})
        stages.append({"stage_role": "synthesizer", "agent": assignments["synthesizer"]})

    merged = []
    for stage in stages:
        if not stage["agent"]:
            continue
        if merged and merged[-1]["agent"] == stage["agent"]:
            prior = merged[-1]["stage_role"]
            current = stage["stage_role"]
            if prior == "planner" and current == "executor":
                merged[-1]["stage_role"] = "planner_executor"
            elif prior == "critic" and current == "synthesizer":
                merged[-1]["stage_role"] = "critic_final"
            else:
                merged.append(stage)
        else:
            merged.append(stage)

    steps = []
    for index, stage in enumerate(merged):
        agent_name = stage["agent"]
        role = _normalize_agent_specialty(agent_name, getattr(members.get(agent_name), "agent_type", None))
        input_mode = "user_only" if index == 0 else ("user_plus_previous" if index == 1 else "user_plus_all_previous")
        step = {
            "agent": agent_name,
            "role": role,
            "stage_role": stage["stage_role"],
            "input_mode": input_mode,
            "task": _build_stage_task(stage["stage_role"], role, style, task_type),
            "output_contract": _build_stage_output_contract(stage["stage_role"], style, task_type),
            "generation_hints": _stage_generation_hints(stage["stage_role"]),
            "task_id": "task-root",
        }
        steps.append(step)

    return steps, assignments


def _build_sequential_pipeline(channel, db, workspace, mentions: List[str], prompt: str):
    participant_names = [p.agent_name for p in (channel.participants or [])]
    if not participant_names:
        return None, []

    members = _participant_members(channel, db, workspace)
    task_type = _classify_task_type(prompt)
    steps, assignments = _build_pipeline_steps(participant_names, task_type, prompt, members)
    if not steps:
        return None, []

    run_id = _make_run_id()
    orchestration = {
        "mode": "sequential_pipeline",
        "run_id": run_id,
        "task_type": task_type,
        "collaboration_style": _infer_collaboration_style(prompt, task_type),
        "prompt": prompt,
        "sequence": [step["agent"] for step in steps],
        "steps": steps,
        "completed": [],
        "selected_lead": steps[0]["agent"],
        "current_step": 0,
        "current_task_id": "task-root",
        "status": "active",
        "assignments": assignments,
        "task_graph": _build_task_graph(prompt, task_type),
        "state_store": _build_initial_state_store(prompt, task_type),
        "bus": [],
        "termination": {
            "max_iterations": 3,
            "confidence_threshold": 0.9,
            "stop_on_no_new_issues": True,
        },
        "generation_hints": steps[0].get("generation_hints", {"max_tokens": 480, "temperature": 0.2}),
    }
    _append_bus_message(orchestration, {
        "task_id": "task-root",
        "from": "orchestrator",
        "to": steps[0]["agent"],
        "type": "task_created",
        "content": {
            "task": _summarize_text(prompt, 400),
            "task_type": task_type,
            "assignments": assignments,
        },
        "metadata": {
            "confidence": 1.0,
            "iteration": 0,
            "status": "ready",
        },
    })
    return orchestration, [steps[0]["agent"]]


def _parse_critic_feedback(text: str) -> dict:
    content = (text or "").strip()
    lower = content.lower()

    verdict_match = re.search(r"verdict\s*:\s*(pass|needs_revision)", content, flags=re.I)
    verdict = verdict_match.group(1).lower() if verdict_match else ("pass" if "verdict: pass" in lower else "needs_revision")

    confidence_match = re.search(r"confidence\s*:\s*([01](?:\.\d+)?)", content, flags=re.I)
    confidence = float(confidence_match.group(1)) if confidence_match else (0.92 if verdict == "pass" else 0.55)

    issues = []
    suggestions = []
    final_text = None
    section = None
    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        lower_line = line.lower()
        if lower_line.startswith("issues:"):
            section = "issues"
            remainder = line.split(":", 1)[1].strip()
            if remainder:
                issues.append(remainder)
            continue
        if lower_line.startswith("suggestions:"):
            section = "suggestions"
            remainder = line.split(":", 1)[1].strip()
            if remainder:
                suggestions.append(remainder)
            continue
        if lower_line.startswith("final:"):
            section = "final"
            remainder = line.split(":", 1)[1].strip()
            final_text = remainder or ""
            continue
        if line.startswith("-"):
            item = line.lstrip("- ").strip()
            if section == "issues":
                issues.append(item)
            elif section == "suggestions":
                suggestions.append(item)
            elif section == "final":
                final_text = ((final_text or "") + "\n" + item).strip()
            continue
        if section == "final":
            final_text = ((final_text or "") + "\n" + line).strip()

    normalized_issue_fingerprint = [re.sub(r"\s+", " ", item.lower()).strip() for item in issues]
    return {
        "verdict": verdict,
        "confidence": confidence,
        "issues": issues,
        "issue_fingerprint": normalized_issue_fingerprint,
        "suggestions": suggestions,
        "final": final_text.strip() if final_text else None,
    }


def _advance_sequential_pipeline(event: Event) -> List[str]:
    orchestration = _normalize_orchestration((event.metadata or {}).get("orchestration"))
    if not orchestration:
        return []

    sequence = orchestration["sequence"]
    sender = event.source[len("nativeagents:"):] if event.source.startswith("nativeagents:") else ""
    if not sender or sender not in sequence:
        return []

    completed = orchestration["completed"]
    current_step = orchestration["current_step"]
    steps = orchestration.get("steps") or []
    if current_step >= len(sequence) or current_step >= len(steps):
        orchestration["status"] = "complete"
        event.metadata["orchestration"] = orchestration
        return []

    expected_sender = sequence[current_step]
    if sender != expected_sender:
        next_matching_step = next((
            idx for idx in range(current_step, len(sequence))
            if sequence[idx] == sender
        ), None)
        if next_matching_step is None:
            return []
        current_step = next_matching_step

    step = steps[current_step]
    response_text = (
        (event.metadata or {}).get("agent_raw_content")
        or ((event.payload or {}).get("content") or "")
    ).strip()
    last_entry = completed[-1] if completed else None
    if not (
        isinstance(last_entry, dict)
        and last_entry.get("agent") == sender
        and last_entry.get("response") == response_text
        and int(last_entry.get("step") or current_step) == current_step
    ):
        completed.append({
            "agent": sender,
            "response": response_text,
            "step": current_step,
            "stage_role": step.get("stage_role"),
        })
    if len(completed) > _MAX_ORCHESTRATION_RESPONSES:
        completed = completed[-_MAX_ORCHESTRATION_RESPONSES:]
    orchestration["completed"] = completed

    state_store = orchestration.setdefault("state_store", {}).setdefault("tasks", {}).setdefault("task-root", {})
    reviews = state_store.setdefault("reviews", [])
    task_graph = orchestration.setdefault("task_graph", [{"task_id": "task-root", "status": "ready"}])
    task_graph[0]["status"] = "in_progress"

    stage_role = step.get("stage_role")
    _append_bus_message(orchestration, {
        "task_id": step.get("task_id", "task-root"),
        "from": sender,
        "to": "orchestrator",
        "type": f"{stage_role}_result",
        "content": {"summary": _summarize_text(response_text, 500), "raw": response_text},
        "metadata": {
            "confidence": 1.0,
            "iteration": int(state_store.get("iterations") or 0),
            "status": stage_role,
        },
    })

    next_step = current_step + 1

    if stage_role == "planner":
        state_store["plan"] = response_text
        state_store["status"] = "planned"
    elif stage_role == "planner_executor":
        state_store["plan"] = response_text
        state_store["draft"] = response_text
        state_store["status"] = "review"
    elif stage_role == "executor":
        state_store["draft"] = response_text
        state_store["status"] = "review"
    elif stage_role in ("critic", "critic_final"):
        feedback = _parse_critic_feedback(response_text)
        feedback["raw"] = response_text
        reviews.append(feedback)
        state_store["reviews"] = reviews
        state_store["iterations"] = int(state_store.get("iterations") or 0) + 1

        previous_feedback = reviews[-2] if len(reviews) >= 2 else None
        no_new_issues = bool(previous_feedback) and feedback["issue_fingerprint"] == previous_feedback.get("issue_fingerprint")
        max_iterations = int(orchestration.get("termination", {}).get("max_iterations", 3))
        confidence_threshold = float(orchestration.get("termination", {}).get("confidence_threshold", 0.9))

        should_finalize = (
            feedback["verdict"] == "pass"
            or feedback["confidence"] >= confidence_threshold
            or state_store["iterations"] >= max_iterations
            or no_new_issues
        )

        if should_finalize:
            if stage_role == "critic_final":
                final_answer = feedback.get("final") or response_text
                state_store["final"] = final_answer
                state_store["status"] = "complete"
                task_graph[0]["status"] = "complete"
                orchestration["status"] = "complete"
                orchestration["completed_by"] = sender
                event.metadata["orchestration"] = orchestration
                return []
            next_step = min(current_step + 1, len(steps))
            state_store["status"] = "synthesizing"
        else:
            executor_step = next(
                (idx for idx, item in enumerate(steps) if item.get("stage_role") in ("planner_executor", "executor")),
                current_step + 1,
            )
            next_step = executor_step
            state_store["status"] = "revision_requested"
            _append_bus_message(orchestration, {
                "task_id": "task-root",
                "from": sender,
                "to": steps[executor_step]["agent"],
                "type": "revision_requested",
                "content": {
                    "verdict": feedback["verdict"],
                    "issues": feedback["issues"],
                    "suggestions": feedback["suggestions"],
                },
                "metadata": {
                    "confidence": feedback["confidence"],
                    "iteration": state_store["iterations"],
                    "status": "needs_revision",
                },
            })
    elif stage_role == "synthesizer":
        state_store["final"] = response_text
        state_store["status"] = "complete"
        task_graph[0]["status"] = "complete"
        orchestration["status"] = "complete"
        orchestration["completed_by"] = sender
        event.metadata["orchestration"] = orchestration
        return []

    orchestration["state_store"] = orchestration.get("state_store", {})
    orchestration["current_step"] = next_step
    if next_step < len(sequence):
        orchestration["generation_hints"] = steps[next_step].get("generation_hints", orchestration.get("generation_hints", {}))
        event.metadata["orchestration"] = orchestration
        return [sequence[next_step]]

    orchestration["status"] = "complete"
    task_graph[0]["status"] = "complete"
    event.metadata["orchestration"] = orchestration
    return []


def _recover_sequential_pipeline(channel, db, workspace) -> Optional[dict]:
    from app.models import EventRecord

    channel_target = f"channel/{channel.name}"
    recent = db.execute(
        select(EventRecord)
        .where(
            EventRecord.network_id == workspace.id,
            EventRecord.target == channel_target,
            EventRecord.type == "workspace.message.posted",
        )
        .order_by(EventRecord.timestamp.desc())
        .limit(8)
    ).scalars().all()

    for evt in recent:
        metadata = getattr(evt, "metadata_", None) or {}
        orchestration = _normalize_orchestration(copy.deepcopy(metadata.get("orchestration")))
        if orchestration:
            return orchestration
    return None


_ROUTER_PROMPT = """\
You are a conversation router for a multi-agent workspace. Your job is to \
decide which agent(s) should respond next.

Channel participants:
{participants}
Master agent: {master}

Recent conversation:
{history}

New message from {sender}:
{content}

Rules:
- If the message contains @agent-name mentions, those are strong hints — route to the mentioned agent(s).
- If the sender (human or agent) is delegating a task, route to the most appropriate agent for that task.
- If the sender is reporting results and the master should review or synthesize, output the master.
- If a human asks a general question or gives a broad instruction, route to the master agent.
- If the response is a final answer or conclusion meant for the human user, output STOP.
- If the task appears complete and no further agent action is needed, output STOP.
- When in doubt between STOP and routing, prefer routing to the master agent.

Output EXACTLY one line, no explanation:
- "next:<agent_name>" to trigger exactly one agent
- "stop" if no agent should be triggered"""


def _get_router_api_key() -> str:
    """Resolve the API key: ROUTER_LLM_API_KEY takes priority, then ANTHROPIC_API_KEY."""
    from app.config import config
    if config.ROUTER_LLM_PROVIDER == "openai":
        return config.ROUTER_LLM_API_KEY or os.environ.get("OPENAI_API_KEY", "") or os.environ.get("LOCAL_LLM_API_KEY", "")
    return config.ROUTER_LLM_API_KEY or config.ANTHROPIC_API_KEY


def _get_router_model() -> str:
    """Resolve the model: explicit config or provider default."""
    from app.config import config
    if config.ROUTER_LLM_MODEL:
        return config.ROUTER_LLM_MODEL
    if config.ROUTER_LLM_PROVIDER == "openai":
        return "gpt-4o-mini"
    return "claude-haiku-4-5-20251001"


def _get_llm_client():
    """Lazy-init the LLM client based on provider config."""
    global _llm_client, _llm_provider
    from app.config import config

    provider = config.ROUTER_LLM_PROVIDER
    if _llm_client is not None and _llm_provider == provider:
        return _llm_client, provider

    api_key = _get_router_api_key()

    if provider == "openai":
        from openai import OpenAI
        kwargs = {"api_key": api_key}
        if config.ROUTER_LLM_BASE_URL:
            kwargs["base_url"] = config.ROUTER_LLM_BASE_URL
        _llm_client = OpenAI(**kwargs)
    else:
        import anthropic
        _llm_client = anthropic.Anthropic(api_key=api_key)

    _llm_provider = provider
    return _llm_client, provider


async def _route_with_llm(channel, new_event: Event, db, workspace) -> List[str]:
    """Use a small LLM to decide which agent(s) should respond next.

    Returns a list of agent names to target, or an empty list (stop).
    Falls back to empty list on any error.
    """
    from app.config import config
    from app.models import EventRecord

    if config.ROUTER_LLM_PROVIDER != "openai" and not _get_router_api_key():
        logger.warning("LLM router: no API key set, defaulting to stop")
        return []

    # Fetch last 5 chat messages from this channel
    channel_target = f"channel/{channel.name}"
    recent = db.execute(
        select(EventRecord)
        .where(
            EventRecord.network_id == workspace.id,
            EventRecord.target == channel_target,
            EventRecord.type == "workspace.message.posted",
        )
        .order_by(EventRecord.timestamp.desc())
        .limit(5)
    ).scalars().all()

    # Build conversation history (oldest first)
    recent.reverse()
    history_lines = []
    for evt in recent:
        payload = evt.payload or {}
        msg_type = payload.get("message_type", "chat")
        if msg_type in ("thinking", "status"):
            continue
        source = evt.source
        if source.startswith("human:"):
            label = "human"
        elif source.startswith("nativeagents:"):
            label = source[len("nativeagents:"):]
        else:
            label = source
        text = (payload.get("content") or "")[:500]  # Truncate long messages
        history_lines.append(f"[{label}] {text}")

    history = "\n".join(history_lines) if history_lines else "(no prior messages)"

    # Participant list with role/description for better routing
    from app.models import WorkspaceMember
    participant_names = [p.agent_name for p in (channel.participants or [])]
    members = {
        m.agent_name: m for m in db.execute(
            select(WorkspaceMember).where(
                WorkspaceMember.workspace_id == workspace.id,
                WorkspaceMember.agent_name.in_(participant_names),
            )
        ).scalars().all()
    }
    participant_lines = []
    for name in participant_names:
        m = members.get(name)
        role = m.role if m else "member"
        desc = m.description if m and m.description else ""
        line = f"  - {name} (role: {role})"
        if desc:
            line += f" — {desc}"
        participant_lines.append(line)
    participants_str = "\n".join(participant_lines) if participant_lines else "  (none)"

    master = channel.master_agent or "(none)"
    sender = new_event.source
    if sender.startswith("nativeagents:"):
        sender = sender[len("nativeagents:"):]

    content = (new_event.payload or {}).get("content", "")[:500]

    prompt = _ROUTER_PROMPT.format(
        participants=participants_str,
        master=master,
        history=history,
        sender=sender,
        content=content,
    )

    try:
        client, provider = _get_llm_client()
        model = _get_router_model()

        # Synchronous LLM call — fast (~500ms) router decision
        if provider == "openai":
            response = client.chat.completions.create(
                model=model,
                max_tokens=30,
                messages=[{"role": "user", "content": prompt}],
            )
            result = response.choices[0].message.content.strip().lower()
        else:
            response = client.messages.create(
                model=model,
                max_tokens=30,
                messages=[{"role": "user", "content": prompt}],
            )
            result = response.content[0].text.strip().lower()

        logger.info("LLM router decision: %s (channel=%s, sender=%s, provider=%s)", result, channel.name, sender, provider)

        if result.startswith("next:"):
            agent_name = result[len("next:"):].strip().split(",")[0].strip()
            # Validate against actual participants
            valid_participants = {p.agent_name for p in (channel.participants or [])}
            if agent_name in valid_participants:
                return [agent_name]
            logger.warning("LLM router returned unknown agent: %s (valid: %s)", agent_name, valid_participants)
            return []
        else:
            # "stop" or any unrecognized output → stop
            return []

    except Exception as e:
        logger.error("LLM router failed, defaulting to stop: %s", e)
        return []


_DEFAULT_TITLES = {"New Thread", "Session 1", None, ""}


def _auto_title_channel(channel, content: str, db) -> None:
    """Set channel title from message content if still using a default title."""
    if channel.title not in _DEFAULT_TITLES:
        return
    if not content or not content.strip():
        return
    # Use first line, truncated to 60 chars
    first_line = content.strip().split("\n")[0]
    title = first_line[:60].rstrip()
    if len(first_line) > 60:
        title += "..."
    channel.title = title
    db.flush()


async def _handle_message_posted(event: Event, ctx: PipelineContext) -> Optional[Event]:
    """
    workspace.message.posted → route messages to the right agents.

    Routing rules (human messages):
    - Starts with @agent-name → route to that agent only
    - No leading @mention → channel master (or all participants if no master)

    Routing rules (agent messages in multi-agent threads):
    - LLM router (Haiku) evaluates the last few messages and decides:
      - "next:agent-name" → route to that agent
      - "stop" → no targeting, conversation rests until human speaks
    - Fallback (single-agent threads or router disabled): no routing needed.
    """
    from app.models import Channel, WorkspaceMember

    db = ctx.extra["db"]
    workspace = ctx.extra["workspace"]
    payload = event.payload or {}
    content = payload.get("content", "")
    message_type = payload.get("message_type", "chat")

    # "thinking" and "status" messages are intermediate agent output —
    # they should NOT trigger other agents.
    if message_type in ("thinking", "status"):
        return event

    # Parse @mentions from message content (used for human message routing)
    known_agents = [
        m.agent_name for m in db.execute(
            select(WorkspaceMember).where(
                WorkspaceMember.workspace_id == workspace.id,
            )
        ).scalars().all()
    ]
    mentions = _extract_mentions(content, known_agents)

    # Resolve channel (needed for both agent and human message routing)
    channel = None
    if event.target.startswith("channel/"):
        channel_name = event.target[len("channel/"):]
        channel = db.execute(
            select(Channel).where(
                Channel.workspace_id == workspace.id,
                Channel.name == channel_name,
            )
        ).scalar_one_or_none()

    # Auto-name channel from first human message if title is default/empty
    if event.source.startswith("human:") and channel:
        _auto_title_channel(channel, content, db)

    # Skip non-human, non-agent sources
    if not event.source.startswith("human:") and not event.source.startswith("nativeagents:"):
        return event

    if not channel:
        return event

    # Routing is derived from the current message state, not caller-provided targets.
    event.metadata.pop("target_agents", None)

    # ── Multi-agent channel: always use LLM router ──────────────────
    if len(channel.participants or []) >= 2:
        from app.config import config
        if config.CONTINUOUS_DISCUSSION_ENABLED:
            if event.source.startswith("human:"):
                if _is_user_stop_request(event):
                    event.metadata.pop("orchestration", None)
                else:
                    orchestration, targets = _build_sequential_pipeline(channel, db, workspace, mentions, content)
                    if orchestration and targets:
                        event.metadata["orchestration"] = orchestration
                        event.metadata["target_agents"] = targets
            else:
                orchestration = event.metadata.get("orchestration")
                if not (isinstance(orchestration, dict) and orchestration.get("mode") == "sequential_pipeline"):
                    orchestration = _recover_sequential_pipeline(channel, db, workspace)
                    if orchestration:
                        event.metadata["orchestration"] = orchestration
                if isinstance(orchestration, dict) and orchestration.get("mode") == "sequential_pipeline":
                    targets = _advance_sequential_pipeline(event)
                    if targets:
                        event.metadata["target_agents"] = targets
                else:
                    sender = event.source[len("nativeagents:"):]
                    targets = _mentioned_targets(mentions, sender)
                    if targets:
                        event.metadata["target_agents"] = targets
        elif config.ROUTER_LLM_ENABLED and (config.ROUTER_LLM_PROVIDER == "openai" or _get_router_api_key()):
            targets = await _route_with_llm(channel, event, db, workspace)
            if targets:
                event.metadata["target_agents"] = targets
            # else: stop — conversation rests, no targeting
        else:
            # LLM router not available — fallback to mention or master
            targets = _fallback_targets(event, channel, mentions)
            if targets:
                event.metadata["target_agents"] = targets
    # ── Single-agent channel ────────────────────────────────────────
    else:
        targets = _fallback_targets(event, channel, mentions)
        if targets:
            event.metadata["target_agents"] = targets

    # Auto-add targeted agents as channel participants so they can poll
    # for messages on this channel.
    from app.models import ChannelMember
    existing = {p.agent_name for p in (channel.participants or [])}
    for agent_name in event.metadata.get("target_agents", []):
        if agent_name not in existing:
            db.add(ChannelMember(channel_id=channel.id, agent_name=agent_name))
            existing.add(agent_name)
    db.flush()

    return event


# ---------------------------------------------------------------------------
# Handler dispatch table
# ---------------------------------------------------------------------------

_HANDLERS = {
    "network.agent.join": _handle_agent_join,
    "network.agent.leave": _handle_agent_leave,
    "network.agent.remove": _handle_agent_remove,
    "network.ping": _handle_ping,
    "network.channel.create": _handle_channel_create,
    "network.channel.join": _handle_channel_join,
    "network.channel.leave": _handle_channel_leave,
    WorkspaceEventTypes.MESSAGE_POSTED: _handle_message_posted,
}
