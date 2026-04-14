# -*- coding: utf-8 -*-
"""
Tests for the event-native API (POST/GET /v1/events).
"""

import pytest


class TestSendEvent:
    """POST /v1/events — send events through the pipeline."""

    def test_send_message_event(self, client, workspace):
        """Send a workspace.message.posted event through the pipeline."""
        channel_name = workspace["channel"]["name"]
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Hello, world!"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert resp.status_code == 200
        data = resp.json()["data"]
        assert data["type"] == "workspace.message.posted"
        assert data["source"] == "human:user1"
        assert data["target"] == f"channel/{channel_name}"
        assert "id" in data
        assert "timestamp" in data

    def test_send_event_missing_network(self, client, workspace):
        """Events without network field are rejected."""
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": "channel/test",
        })
        assert resp.status_code == 400

    def test_send_event_invalid_network(self, client, workspace):
        """Events with nonexistent network are rejected."""
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": "channel/test",
            "network": "nonexistent",
        })
        assert resp.status_code == 404

    def test_send_event_wrong_token(self, client, workspace):
        """Events with wrong token are rejected by auth mod."""
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": "channel/test",
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": "wrong-token"})
        assert resp.status_code == 401

    def test_send_event_stamps_network_id(self, client, workspace):
        """Auth mod stamps network ID on the event."""
        channel_name = workspace["channel"]["name"]
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-alpha",
            "target": f"channel/{channel_name}",
            "payload": {"content": "test"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert resp.status_code == 200

        # Verify event was persisted
        poll = client.get("/v1/events", params={"network": workspace["id"]},
                          headers={"X-Workspace-Token": workspace["token"]})
        assert poll.status_code == 200
        events = poll.json()["data"]["events"]
        assert len(events) >= 1
        found = [e for e in events if e["type"] == "workspace.message.posted"]
        assert len(found) >= 1

    def test_send_event_with_metadata(self, client, workspace):
        """Custom metadata is preserved through the pipeline."""
        channel_name = workspace["channel"]["name"]
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-alpha",
            "target": f"channel/{channel_name}",
            "payload": {"content": "test"},
            "metadata": {"custom_key": "custom_value"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert resp.status_code == 200
        data = resp.json()["data"]
        assert data["metadata"]["custom_key"] == "custom_value"

    def test_human_message_routes_to_master(self, client, workspace):
        """Human messages are routed to the channel master agent."""
        channel_name = workspace["channel"]["name"]
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Hello agent!"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert resp.status_code == 200
        data = resp.json()["data"]
        # workspace_mod should add target_agents with the channel master
        assert "target_agents" in data["metadata"]
        assert "agent-alpha" in data["metadata"]["target_agents"]


    def test_agent_message_master_no_targeting_in_single_agent_channel(self, client, workspace):
        """Master agent messages in single-agent channels have no target_agents.

        With the LLM router, multi-agent routing uses the router.
        In single-agent channels (or when router is disabled), the fallback
        applies: master's own messages get no targeting.
        """
        channel_name = workspace["channel"]["name"]
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-alpha",
            "target": f"channel/{channel_name}",
            "payload": {
                "content": "@agent-beta please review the code",
                "message_type": "chat",
            },
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert resp.status_code == 200
        data = resp.json()["data"]
        # Master's message in a single-agent channel — no targeting
        assert "target_agents" not in data["metadata"]

    def test_master_message_without_mentions_no_target_agents(self, client, workspace):
        """Master agent messages without mentions have no target_agents (no self-trigger)."""
        channel_name = workspace["channel"]["name"]
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-alpha",  # agent-alpha is the channel master
            "target": f"channel/{channel_name}",
            "payload": {"content": "Just a status update"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert resp.status_code == 200
        data = resp.json()["data"]
        # Master's own messages should NOT trigger itself
        assert "target_agents" not in data["metadata"]

    def test_member_message_without_mentions_routes_to_master(self, client, workspace):
        """Member agent messages without mentions route back to channel master."""
        # Add a member agent
        client.post("/v1/join", json={
            "agent_name": "agent-beta",
            "token": workspace["token"],
            "network": workspace["id"],
        })

        channel_name = workspace["channel"]["name"]
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-beta",  # member, not master
            "target": f"channel/{channel_name}",
            "payload": {"content": "I finished the task."},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert resp.status_code == 200
        data = resp.json()["data"]
        # Member's response should be routed back to the master
        assert data["metadata"]["target_agents"] == ["agent-alpha"]

    def test_member_message_with_mention_routes_to_mentioned_agent(self, client, workspace):
        """Agent messages with explicit @mentions route to the mentioned agent."""
        # Add member agents to workspace (not to channel — so channel stays single-participant)
        for name in ["agent-beta", "agent-gamma"]:
            client.post("/v1/join", json={
                "agent_name": name,
                "token": workspace["token"],
                "network": workspace["id"],
            })

        channel_name = workspace["channel"]["name"]
        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-beta",
            "target": f"channel/{channel_name}",
            "payload": {"content": "@agent-gamma can you review this?"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert resp.status_code == 200
        data = resp.json()["data"]
        # Explicit @mention routes directly to the mentioned agent
        assert data["metadata"]["target_agents"] == ["agent-gamma"]

    def test_multi_agent_pipeline_routes_one_agent_at_a_time(self, client, workspace):
        client.post("/v1/join", json={
            "agent_name": "agent-beta",
            "agent_type": "local-review",
            "token": workspace["token"],
            "network": workspace["id"],
        })
        client.post("/v1/join", json={
            "agent_name": "agent-gamma",
            "agent_type": "local-code",
            "token": workspace["token"],
            "network": workspace["id"],
        })

        channel_name = workspace["channel"]["name"]
        for name in ["agent-beta", "agent-gamma"]:
            client.post("/v1/events", json={
                "type": "network.channel.join",
                "source": "human:user1",
                "target": f"channel/{channel_name}",
                "payload": {"channel": channel_name, "agent_name": name},
                "network": workspace["id"],
            }, headers={"X-Workspace-Token": workspace["token"]})

        human_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Implement a Python function to parse CSV rows safely."},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert human_resp.status_code == 200
        human_data = human_resp.json()["data"]
        assert human_data["metadata"]["target_agents"] == ["agent-alpha"]
        assert human_data["metadata"]["orchestration"]["sequence"] == [
            "agent-alpha", "agent-gamma", "agent-beta", "agent-alpha"
        ]
        assert human_data["metadata"]["orchestration"]["steps"][0]["stage_role"] == "planner"
        assert human_data["metadata"]["orchestration"]["steps"][-1]["stage_role"] == "synthesizer"

        coder_orchestration = human_data["metadata"]["orchestration"]
        reasoner_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-alpha",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Plan Summary: Parse CSV rows safely.\nSubtasks:\n- Read headers\n- Validate rows\nApproach:\n- Use csv.DictReader\nSuccess Checks:\n- Missing headers are rejected"},
            "metadata": {"orchestration": coder_orchestration},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert reasoner_resp.status_code == 200
        reasoner_data = reasoner_resp.json()["data"]
        assert reasoner_data["metadata"]["target_agents"] == ["agent-gamma"]
        assert reasoner_data["metadata"]["orchestration"]["completed"] == [{
            "agent": "agent-alpha",
            "response": "Plan Summary: Parse CSV rows safely.\nSubtasks:\n- Read headers\n- Validate rows\nApproach:\n- Use csv.DictReader\nSuccess Checks:\n- Missing headers are rejected",
            "step": 0,
            "stage_role": "planner",
        }]

        thinker_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-gamma",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Draft:\nUse csv.DictReader, check required headers, reject malformed rows.\nChecks:\n- Validate column names\n- Guard malformed quoting"},
            "metadata": {"orchestration": reasoner_data["metadata"]["orchestration"]},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert thinker_resp.status_code == 200
        thinker_data = thinker_resp.json()["data"]
        assert thinker_data["metadata"]["target_agents"] == ["agent-beta"]

        final_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-beta",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Verdict: pass\nConfidence: 0.95\nIssues:\n- [low] Add one malformed-row example\nSuggestions:\n- Mention a malformed-row test"},
            "metadata": {"orchestration": thinker_data["metadata"]["orchestration"]},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert final_resp.status_code == 200
        final_data = final_resp.json()["data"]
        assert final_data["metadata"]["target_agents"] == ["agent-alpha"]
        assert final_data["metadata"]["orchestration"]["state_store"]["tasks"]["task-root"]["status"] == "synthesizing"

        synth_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-alpha",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Final:\nUse csv.DictReader, validate required headers, reject malformed rows, and cover malformed-row tests."},
            "metadata": {"orchestration": final_data["metadata"]["orchestration"]},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert synth_resp.status_code == 200
        synth_data = synth_resp.json()["data"]
        assert "target_agents" not in synth_data["metadata"]
        assert synth_data["metadata"]["orchestration"]["status"] == "complete"
        assert synth_data["metadata"]["orchestration"]["state_store"]["tasks"]["task-root"]["final"].startswith("Final:")
        assert [item["agent"] for item in synth_data["metadata"]["orchestration"]["completed"]] == [
            "agent-alpha", "agent-gamma", "agent-beta", "agent-alpha"
        ]

    def test_multi_agent_pipeline_recovers_when_agent_reply_omits_metadata(self, client, workspace):
        client.post("/v1/join", json={
            "agent_name": "agent-beta",
            "agent_type": "local-review",
            "token": workspace["token"],
            "network": workspace["id"],
        })
        client.post("/v1/join", json={
            "agent_name": "agent-gamma",
            "agent_type": "local-code",
            "token": workspace["token"],
            "network": workspace["id"],
        })

        channel_name = workspace["channel"]["name"]
        for name in ["agent-beta", "agent-gamma"]:
            client.post("/v1/events", json={
                "type": "network.channel.join",
                "source": "human:user1",
                "target": f"channel/{channel_name}",
                "payload": {"channel": channel_name, "agent_name": name},
                "network": workspace["id"],
            }, headers={"X-Workspace-Token": workspace["token"]})

        human_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Implement a small Python CSV parser."},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert human_resp.status_code == 200
        human_data = human_resp.json()["data"]
        assert human_data["metadata"]["target_agents"] == ["agent-alpha"]

        # Simulate an adapter that replies without orchestration metadata.
        recovered_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-alpha",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Plan Summary: Use csv.DictReader.\nSubtasks:\n- Read rows\nApproach:\n- Validate headers\nSuccess Checks:\n- Missing headers rejected"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert recovered_resp.status_code == 200
        recovered_data = recovered_resp.json()["data"]
        assert recovered_data["metadata"]["target_agents"] == ["agent-gamma"]
        assert recovered_data["metadata"]["orchestration"]["completed"] == [{
            "agent": "agent-alpha",
            "response": "Plan Summary: Use csv.DictReader.\nSubtasks:\n- Read rows\nApproach:\n- Validate headers\nSuccess Checks:\n- Missing headers rejected",
            "step": 0,
            "stage_role": "planner",
        }]

    def test_reasoner_thinker_pipeline_is_hardcoded_for_option_tasks(self, client, workspace):
        client.post("/v1/join", json={
            "agent_name": "agent-beta",
            "agent_type": "local-review",
            "token": workspace["token"],
            "network": workspace["id"],
        })

        channel_name = workspace["channel"]["name"]
        client.post("/v1/events", json={
            "type": "network.channel.join",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"channel": channel_name, "agent_name": "agent-beta"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        human_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Decide the best logo direction for Aurviz smart glasses."},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert human_resp.status_code == 200
        orchestration = human_resp.json()["data"]["metadata"]["orchestration"]
        assert orchestration["sequence"] == ["agent-alpha", "agent-beta", "agent-alpha"]
        assert orchestration["steps"][0]["input_mode"] == "user_only"
        assert orchestration["steps"][1]["input_mode"] == "user_plus_previous"
        assert orchestration["steps"][2]["input_mode"] == "user_plus_all_previous"
        assert orchestration["steps"][0]["stage_role"] == "planner"
        assert orchestration["steps"][1]["stage_role"] == "executor"
        assert orchestration["steps"][2]["stage_role"] == "critic_final"
        assert "options:" in orchestration["steps"][0]["output_contract"].lower()
        assert "critique:" in orchestration["steps"][1]["output_contract"].lower()
        assert "verdict:" in orchestration["steps"][2]["output_contract"].lower()

    def test_direct_question_uses_answer_oriented_stage_contracts(self, client, workspace):
        client.post("/v1/join", json={
            "agent_name": "agent-beta",
            "agent_type": "local-review",
            "token": workspace["token"],
            "network": workspace["id"],
        })

        channel_name = workspace["channel"]["name"]
        client.post("/v1/events", json={
            "type": "network.channel.join",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"channel": channel_name, "agent_name": "agent-beta"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        human_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"content": "What is a supernova?"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert human_resp.status_code == 200
        orchestration = human_resp.json()["data"]["metadata"]["orchestration"]
        assert orchestration["sequence"] == ["agent-alpha", "agent-beta", "agent-alpha"]
        assert orchestration["steps"][0]["stage_role"] == "planner"
        assert "answer:" in orchestration["steps"][0]["output_contract"].lower()
        assert "plan summary" not in orchestration["steps"][0]["output_contract"].lower()
        assert "answer the user task directly" in orchestration["steps"][0]["task"].lower()
        assert orchestration["steps"][1]["stage_role"] == "executor"
        assert "improved answer:" in orchestration["steps"][1]["output_contract"].lower()
        assert "fix what is weak or missing" in orchestration["steps"][1]["task"].lower()
        assert orchestration["steps"][2]["stage_role"] == "critic_final"
        assert "final:" in orchestration["steps"][2]["output_contract"].lower()

    def test_reasoner_coder_combo_builds_valid_two_agent_pipeline(self, client, workspace):
        client.post("/v1/join", json={
            "agent_name": "agent-gamma",
            "agent_type": "local-code",
            "token": workspace["token"],
            "network": workspace["id"],
        })

        channel_name = workspace["channel"]["name"]
        client.post("/v1/events", json={
            "type": "network.channel.join",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"channel": channel_name, "agent_name": "agent-gamma"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        human_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"content": "What is a supernova?"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert human_resp.status_code == 200
        orchestration = human_resp.json()["data"]["metadata"]["orchestration"]
        assert orchestration["sequence"] == ["agent-alpha", "agent-gamma", "agent-alpha"]
        assert [step["stage_role"] for step in orchestration["steps"]] == ["planner", "executor", "critic_final"]

    def test_thinker_coder_combo_builds_valid_two_agent_pipeline(self, client):
        workspace_resp = client.post("/v1/workspaces", json={
            "name": "Thinker Coder Workspace",
            "agent_name": "agent-alpha",
            "agent_type": "local-review",
            "creator_email": "test@example.com",
        })
        assert workspace_resp.status_code == 200
        workspace = workspace_resp.json()["data"]
        headers = {"X-Workspace-Token": workspace["token"]}

        client.post("/v1/join", json={
            "agent_name": "agent-gamma",
            "agent_type": "local-code",
            "token": workspace["token"],
            "network": workspace["workspaceId"],
        })

        channel_name = workspace["channel"]["name"]
        client.post("/v1/events", json={
            "type": "network.channel.join",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"channel": channel_name, "agent_name": "agent-gamma"},
            "network": workspace["workspaceId"],
        }, headers=headers)

        human_resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"content": "Explain what a supernova is."},
            "network": workspace["workspaceId"],
        }, headers=headers)

        assert human_resp.status_code == 200
        orchestration = human_resp.json()["data"]["metadata"]["orchestration"]
        assert orchestration["sequence"] == ["agent-alpha", "agent-gamma", "agent-alpha"]
        assert [step["stage_role"] for step in orchestration["steps"]] == ["planner", "executor", "critic_final"]

    def test_human_stop_message_halts_continuous_discussion(self, client, workspace):
        client.post("/v1/join", json={
            "agent_name": "agent-beta",
            "agent_type": "local-review",
            "token": workspace["token"],
            "network": workspace["id"],
        })
        client.post("/v1/join", json={
            "agent_name": "agent-gamma",
            "agent_type": "local-code",
            "token": workspace["token"],
            "network": workspace["id"],
        })

        channel_name = workspace["channel"]["name"]
        for name in ["agent-beta", "agent-gamma"]:
            client.post("/v1/events", json={
                "type": "network.channel.join",
                "source": "human:user1",
                "target": f"channel/{channel_name}",
                "payload": {"channel": channel_name, "agent_name": name},
                "network": workspace["id"],
            }, headers={"X-Workspace-Token": workspace["token"]})

        resp = client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "human:user1",
            "target": f"channel/{channel_name}",
            "payload": {"content": "stop discussion"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        assert resp.status_code == 200
        data = resp.json()["data"]
        assert "target_agents" not in data["metadata"]
        assert "orchestration" not in data["metadata"]


class TestPollEvents:
    """GET /v1/events — poll events from a network."""

    def test_poll_empty_network(self, client, workspace):
        """Polling a new network returns empty list."""
        resp = client.get("/v1/events", params={"network": workspace["id"]},
                          headers={"X-Workspace-Token": workspace["token"]})
        assert resp.status_code == 200
        data = resp.json()["data"]
        assert data["events"] == []
        assert data["has_more"] is False

    def test_poll_after_send(self, client, workspace):
        """Events appear after being sent."""
        channel_name = workspace["channel"]["name"]
        # Send an event
        client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-alpha",
            "target": f"channel/{channel_name}",
            "payload": {"content": "msg1"},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        # Poll
        resp = client.get("/v1/events", params={"network": workspace["id"]},
                          headers={"X-Workspace-Token": workspace["token"]})
        assert resp.status_code == 200
        events = resp.json()["data"]["events"]
        assert len(events) == 1
        assert events[0]["payload"]["content"] == "msg1"

    def test_poll_filter_by_type(self, client, workspace):
        """Filter events by type prefix."""
        channel_name = workspace["channel"]["name"]
        # Send two different event types
        for etype in ("workspace.message.posted", "workspace.session.created"):
            client.post("/v1/events", json={
                "type": etype,
                "source": "nativeagents:agent-alpha",
                "target": f"channel/{channel_name}",
                "payload": {},
                "network": workspace["id"],
            }, headers={"X-Workspace-Token": workspace["token"]})

        # Filter by workspace.session
        resp = client.get("/v1/events", params={
            "network": workspace["id"],
            "type": "workspace.session",
        }, headers={"X-Workspace-Token": workspace["token"]})
        events = resp.json()["data"]["events"]
        assert len(events) == 1
        assert events[0]["type"] == "workspace.session.created"

    def test_poll_filter_by_target(self, client, workspace):
        """Filter events by target address."""
        channel_name = workspace["channel"]["name"]
        client.post("/v1/events", json={
            "type": "workspace.message.posted",
            "source": "nativeagents:agent-alpha",
            "target": f"channel/{channel_name}",
            "payload": {},
            "network": workspace["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})

        # Filter by exact target
        resp = client.get("/v1/events", params={
            "network": workspace["id"],
            "target": f"channel/{channel_name}",
        }, headers={"X-Workspace-Token": workspace["token"]})
        events = resp.json()["data"]["events"]
        assert len(events) == 1

        # Different target returns empty
        resp2 = client.get("/v1/events", params={
            "network": workspace["id"],
            "target": "channel/nonexistent",
        }, headers={"X-Workspace-Token": workspace["token"]})
        assert resp2.json()["data"]["events"] == []

    def test_poll_cursor_pagination(self, client, workspace):
        """Cursor-based pagination with after parameter."""
        channel_name = workspace["channel"]["name"]
        # Send 3 events
        event_ids = []
        for i in range(3):
            resp = client.post("/v1/events", json={
                "type": "workspace.message.posted",
                "source": "nativeagents:agent-alpha",
                "target": f"channel/{channel_name}",
                "payload": {"content": f"msg{i}"},
                "network": workspace["id"],
            }, headers={"X-Workspace-Token": workspace["token"]})
            event_ids.append(resp.json()["data"]["id"])

        # Get first page (limit 2)
        resp = client.get("/v1/events", params={
            "network": workspace["id"],
            "limit": 2,
        }, headers={"X-Workspace-Token": workspace["token"]})
        data = resp.json()["data"]
        assert len(data["events"]) == 2
        assert data["has_more"] is True

        # Get second page using cursor
        resp2 = client.get("/v1/events", params={
            "network": workspace["id"],
            "after": data["events"][1]["id"],
        }, headers={"X-Workspace-Token": workspace["token"]})
        data2 = resp2.json()["data"]
        assert len(data2["events"]) == 1
        assert data2["has_more"] is False

    def test_poll_invalid_network(self, client):
        """Polling nonexistent network returns 404."""
        resp = client.get("/v1/events", params={"network": "nonexistent"})
        assert resp.status_code == 404
