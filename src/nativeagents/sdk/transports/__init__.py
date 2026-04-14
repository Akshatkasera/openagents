"""
Transport Layer for NativeAgents.

This package provides transport implementations for agent communication.
Includes WebSocket, gRPC, and base transport abstractions.
"""

# Import base classes
from .base import Transport, Message

# Import transport implementations
from .websocket import WebSocketTransport, create_websocket_transport
from .grpc import GRPCTransport, NativeAgentsGRPCServicer, create_grpc_transport
from .http import HttpTransport
from .mcp import MCPTransport, create_mcp_transport
from .a2a import A2ATransport, create_a2a_transport
from nativeagents.models.network_context import NetworkContext

# Import transport types and models
from nativeagents.models.transport import (
    TransportType,
    ConnectionState,
    PeerMetadata,
    ConnectionInfo,
    AgentConnection,
)
from nativeagents.models.event import Event

# Simplified exports - only working transports
__all__ = [
    # Base classes
    "Transport",
    "Message",
    "Event",
    # Transport implementations
    "WebSocketTransport",
    "GRPCTransport",
    "HttpTransport",
    "MCPTransport",
    "A2ATransport",
    "NetworkContext",
    "NativeAgentsGRPCServicer",
    # Convenience functions
    "create_websocket_transport",
    "create_grpc_transport",
    "create_mcp_transport",
    "create_a2a_transport",
    # Transport types and models
    "TransportType",
    "ConnectionState",
    "PeerMetadata",
    "ConnectionInfo",
    "AgentConnection",
]
