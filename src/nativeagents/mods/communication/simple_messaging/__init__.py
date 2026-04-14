"""
Simple Messaging Mod for NativeAgents.

This mod enables direct and broadcast messaging between agents with support for text and file attachments.
Key features:
- Direct messaging between agents
- Broadcast messaging to all agents
- File transfer capabilities
- Support for text and binary file attachments
"""

from nativeagents.mods.communication.simple_messaging.adapter import (
    SimpleMessagingAgentAdapter,
)
from nativeagents.mods.communication.simple_messaging.mod import SimpleMessagingNetworkMod

__all__ = ["SimpleMessagingAgentAdapter", "SimpleMessagingNetworkMod"]
