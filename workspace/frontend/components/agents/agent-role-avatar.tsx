'use client';

import { Brain, Bot, Code2, Lightbulb } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getAgentColor, getAgentRoleKind } from '@/lib/helpers';

const SIZE_CLASSES = {
  sm: 'size-6',
  md: 'size-8',
  lg: 'size-9',
} as const;

const ICON_SIZE_CLASSES = {
  sm: 'size-3.5',
  md: 'size-4',
  lg: 'size-4.5',
} as const;

export function AgentRoleAvatar({
  agentName,
  agentType,
  size = 'md',
  className,
}: {
  agentName: string;
  agentType?: string | null;
  size?: keyof typeof SIZE_CLASSES;
  className?: string;
}) {
  const roleKind = getAgentRoleKind(agentName, agentType);
  const color = getAgentColor(agentName, [], agentType);
  const Icon = roleKind === 'coder'
    ? Code2
    : roleKind === 'thinker'
      ? Lightbulb
      : roleKind === 'reasoner'
        ? Brain
        : Bot;

  return (
    <div
      className={cn(
        'rounded-xl shrink-0 flex items-center justify-center text-white shadow-sm',
        SIZE_CLASSES[size],
        color.initials,
        className,
      )}
      title={`${roleKind} agent`}
    >
      <Icon className={ICON_SIZE_CLASSES[size]} />
    </div>
  );
}
