'use client';

import { useState, useEffect, useMemo } from 'react';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { History, Check, Star } from 'lucide-react';
import type { WorkspaceAgent, WorkspaceSession } from '@/lib/types';
import { getAgentColor, getAgentInitials } from '@/lib/helpers';

interface NewThreadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agents: WorkspaceAgent[];
  sessions?: WorkspaceSession[];
  initialParticipants?: string[];
  initialMaster?: string | null;
  title?: string;
  description?: string;
  submitLabel?: string;
  allowResume?: boolean;
  onCreateThread: (opts: { master: string; participants: string[]; resumeFrom?: string }) => void | Promise<void>;
}

export function NewThreadDialog({
  open,
  onOpenChange,
  agents,
  sessions,
  initialParticipants = [],
  initialMaster = null,
  title = 'New Thread',
  description,
  submitLabel,
  allowResume = true,
  onCreateThread,
}: NewThreadDialogProps) {
  const initialParticipantSet = useMemo(() => new Set(initialParticipants), [initialParticipants]);
  // Show all agents — online and offline — so users can see what's available
  const selectableAgents = useMemo(
    () => {
      // Sort: online first, then offline
      const sorted = [...agents].sort((a, b) => {
        if (a.status === 'online' && b.status !== 'online') return -1;
        if (a.status !== 'online' && b.status === 'online') return 1;
        return 0;
      });
      return sorted;
    },
    [agents]
  );
  const agentNames = selectableAgents.map((a) => a.agentName);
  const defaultMaster = initialMaster
    || selectableAgents.find((a) => initialParticipantSet.has(a.agentName))?.agentName
    || selectableAgents.find((a) => a.role === 'master')?.agentName
    || selectableAgents[0]?.agentName
    || '';
  const dialogDescription = description || (
    selectableAgents.length > 1
      ? 'Pick which agents join this conversation.'
      : 'Start a new conversation with your agent.'
  );
  const ctaLabel = submitLabel || (allowResume ? 'Start Thread' : 'Save Agents');

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [master, setMaster] = useState('');
  const [resumeFrom, setResumeFrom] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  // Reset state when dialog opens
  useEffect(() => {
    if (open) {
      if (initialParticipants.length > 0) {
        setSelected(new Set(initialParticipants));
        setMaster(initialMaster || initialParticipants[0] || defaultMaster);
      } else if (selectableAgents.length === 1) {
        setSelected(new Set([selectableAgents[0].agentName]));
        setMaster(selectableAgents[0].agentName);
      } else {
        setSelected(new Set());
        setMaster(defaultMaster);
      }
      setResumeFrom('');
      setSubmitting(false);
    }
  }, [open]);

  const toggleAgent = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) {
        if (name === master) {
          // Deselecting the lead — pick another selected agent as lead, or clear
          next.delete(name);
          const remaining = Array.from(next);
          setMaster(remaining.length > 0 ? remaining[0] : '');
        } else {
          next.delete(name);
        }
      } else {
        next.add(name);
        // First agent selected becomes the lead automatically
        if (next.size === 1 || !master) {
          setMaster(name);
        }
      }
      return next;
    });
  };

  const setAsMaster = (name: string) => {
    setMaster(name);
    // Ensure master is selected
    setSelected((prev) => {
      if (prev.has(name)) return prev;
      const next = new Set(prev);
      next.add(name);
      return next;
    });
  };

  const handleCreate = async () => {
    const participants = agentNames.filter((n) => selected.has(n));
    if (participants.length === 0) return;
    setSubmitting(true);
    try {
      await onCreateThread({
        master: master || participants[0],
        participants,
        resumeFrom: allowResume ? (resumeFrom || undefined) : undefined,
      });
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  // Filter sessions that have messages (lastEventAt != null) for resume picker
  const resumableSessions = (sessions || []).filter(
    (s) => s.status === 'active' && s.lastEventAt != null
  );

  // Check if any selected agent is a Claude Code agent (heuristic: agent type or name contains 'claude')
  const hasClaudeAgent = selectableAgents.some(
    (a) => selected.has(a.agentName) && /claude/i.test(a.agentName)
  );

  const multipleAgents = selectableAgents.length > 1;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">
          {dialogDescription}
        </DialogDescription>

        {/* Agent list */}
        <div className="mt-3 space-y-1.5">
          {selectableAgents.length === 0 && (
            <div className="text-sm text-muted-foreground py-4 text-center space-y-2">
              <p>No agents connected to this workspace.</p>
              <p className="text-xs">Run <code className="bg-muted px-1.5 py-0.5 rounded">node start-local.js</code> from the project root to start agents.</p>
            </div>
          )}
          {selectableAgents.map((agent) => {
            const color = getAgentColor(agent.agentName, agentNames);
            const isSelected = selected.has(agent.agentName);
            const isMaster = agent.agentName === master;
            const isOffline = agent.status !== 'online';

            return (
              <div
                key={agent.agentName}
                className={cn(
                  'flex items-center gap-2.5 px-3 py-2.5 rounded-lg cursor-pointer transition-all border',
                  isSelected
                    ? 'bg-zinc-50 dark:bg-zinc-800/80 border-zinc-200 dark:border-zinc-700'
                    : 'border-transparent opacity-50 hover:opacity-75 hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                )}
                onClick={() => toggleAgent(agent.agentName)}
              >
                {/* Checkbox */}
                <div className={cn(
                  'size-4 rounded shrink-0 flex items-center justify-center border transition-colors',
                  isSelected
                    ? 'bg-blue-500 border-blue-500 text-white'
                    : 'border-zinc-300 dark:border-zinc-600'
                )}>
                  {isSelected && <Check className="size-3" strokeWidth={3} />}
                </div>

                {/* Avatar */}
                <div className={cn(
                  'size-7 rounded-md shrink-0 flex items-center justify-center text-white text-[11px] font-bold',
                  color.initials
                )}>
                  {getAgentInitials(agent.agentName)}
                </div>

                {/* Name */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-sm font-medium truncate">{agent.agentName}</span>
                    {isOffline && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400 font-medium shrink-0">
                        offline
                      </span>
                    )}
                  </div>
                </div>

                {/* Lead badge / set-as-lead button — only show when multiple agents */}
                {multipleAgents && isSelected && (
                  isMaster ? (
                    <span className="flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 font-medium shrink-0">
                      <Star className="size-3 fill-current" />
                      lead
                    </span>
                  ) : (
                    <button
                      onClick={(e) => { e.stopPropagation(); setAsMaster(agent.agentName); }}
                      className="text-[11px] px-2 py-0.5 rounded-full text-muted-foreground hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors shrink-0"
                    >
                      set lead
                    </button>
                  )
                )}
              </div>
            );
          })}
        </div>

        {/* Lead explanation — only when multiple agents are selected */}
        {multipleAgents && selected.size > 1 && (
          <p className="text-[11px] text-muted-foreground/70 mt-2 px-1">
            The <Star className="size-2.5 inline fill-amber-500 text-amber-500 -mt-px" /> lead agent coordinates the others and responds to your messages first.
          </p>
        )}

        {/* Resume from past session — show when there are resumable sessions */}
        {allowResume && hasClaudeAgent && resumableSessions.length > 0 && (
          <div className="mt-3">
            <label className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground mb-1.5">
              <History className="size-3" />
              Resume from past session
            </label>
            <select
              value={resumeFrom}
              onChange={(e) => setResumeFrom(e.target.value)}
              className="w-full text-sm rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">New conversation (no context)</option>
              {resumableSessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.title || s.sessionId}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="flex justify-end gap-2 mt-4">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button size="sm" onClick={handleCreate} disabled={selected.size === 0 || submitting}>
            {submitting ? 'Saving...' : (resumeFrom && allowResume ? 'Resume Thread' : ctaLabel)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
