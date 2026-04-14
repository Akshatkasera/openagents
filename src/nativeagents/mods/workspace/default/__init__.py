"""
Default Workspace Mod for NativeAgents.

This mod provides basic workspace functionality and integrates with
thread messaging capabilities for communication within the workspace.
"""

from nativeagents.mods.workspace.default.adapter import DefaultWorkspaceAgentAdapter
from nativeagents.mods.workspace.default.mod import DefaultWorkspaceNetworkMod

__all__ = ["DefaultWorkspaceAgentAdapter", "DefaultWorkspaceNetworkMod"]
