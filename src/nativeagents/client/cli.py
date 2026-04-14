#!/usr/bin/env python3
"""
NativeAgents CLI.

This CLI is now focused on terminal-first local and networked multi-agent
workflows. Commands are organized into domain modules:
- cli_helpers.py  - shared utility functions
- cli_network.py  - network start/init/list/interact/publish
- cli_agent.py    - agent start/list, agents start/list
- cli_identity.py - certs generate/verify, agentid commands
- cli_daemon.py   - daemon lifecycle and workspace connectivity
- cli_packages.py - install/search/update/runtimes/autostart/remove
- cli_legacy.py   - legacy compatibility commands
- cli_shared.py   - shared state
"""

import sys
from pathlib import Path
from typing import Optional

import typer
from rich import box
from rich.panel import Panel
from rich.progress import Progress, SpinnerColumn, TextColumn
from rich.table import Table

from nativeagents.client.cli_shared import app, console

VERBOSE_MODE = False

from nativeagents.client.cli_helpers import (  # noqa: F401
    configure_workspace_logging,
    get_default_workspace_path,
    initialize_workspace,
    setup_logging,
)

import nativeagents.client.cli_network  # noqa: F401
import nativeagents.client.cli_agent  # noqa: F401
import nativeagents.client.cli_identity  # noqa: F401
import nativeagents.client.cli_daemon  # noqa: F401
import nativeagents.client.cli_packages  # noqa: F401
import nativeagents.client.cli_legacy  # noqa: F401


@app.command("version", rich_help_panel="Client")
def version():
    """Show version information."""
    try:
        from nativeagents import __version__

        console.print(
            Panel.fit(
                f"[bold blue]NativeAgents[/bold blue] [green]v{__version__}[/green]\n"
                "Terminal-first local multi-agent collaboration",
                border_style="blue",
            )
        )
    except ImportError:
        console.print("[yellow]Version information not available[/yellow]")


@app.command("examples", rich_help_panel="SDK")
def show_examples():
    """Show usage examples."""
    examples_text = """
[bold blue]Common Usage Examples:[/bold blue]

[bold green]1. Start the local NativeAgents stack:[/bold green]
   [code]node start-local.js[/code]

[bold green]2. Open the terminal chat client:[/bold green]
   [code]node chat-local.js[/code]

[bold green]3. Start a network from config:[/bold green]
   [code]nativeagents network start path/to/network.yaml[/code]

[bold green]4. Start an agent from YAML:[/bold green]
   [code]nativeagents agent start path/to/agent.yaml[/code]

[bold green]5. Initialize a new workspace directory:[/bold green]
   [code]nativeagents init my_workspace[/code]

[bold cyan]Repository:[/bold cyan]
   [link]https://github.com/Akshatkasera/nativeagents[/link]
"""
    console.print(
        Panel(
            examples_text,
            title="[bold blue]NativeAgents Examples[/bold blue]",
            border_style="blue",
            expand=False,
        )
    )


@app.command("init", rich_help_panel="SDK")
def init_workspace_cmd(
    path: Optional[str] = typer.Argument(None, help="Workspace directory path"),
    force: bool = typer.Option(False, "--force", "-f", help="Overwrite existing workspace"),
):
    """Initialize a new NativeAgents workspace."""
    workspace_path = Path(path) if path else get_default_workspace_path()

    if workspace_path.exists() and not force:
        if workspace_path.is_dir() and any(workspace_path.iterdir()):
            console.print(f"[red]Directory already exists and is not empty: {workspace_path}[/red]")
            console.print("[yellow]Use --force to overwrite existing content[/yellow]")
            raise typer.Exit(1)

    with Progress(
        SpinnerColumn(),
        TextColumn("[progress.description]{task.description}"),
        console=console,
    ) as progress:
        task = progress.add_task("Creating workspace...", total=None)
        try:
            config_path = initialize_workspace(workspace_path)
            progress.update(task, description="[green]Workspace created successfully![/green]")
            console.print(
                Panel.fit(
                    f"[bold green]Workspace initialized![/bold green]\n\n"
                    f"Location: [code]{workspace_path}[/code]\n"
                    f"Config: [code]{config_path}[/code]\n\n"
                    f"[bold cyan]Next steps:[/bold cyan]\n"
                    f"1. [code]cd {workspace_path}[/code]\n"
                    f"2. [code]node start-local.js[/code]",
                    border_style="green",
                )
            )
        except Exception as e:
            progress.update(task, description=f"[red]Failed to create workspace: {e}[/red]")
            console.print(f"[red]Error: {e}[/red]")
            raise typer.Exit(1)


@app.command("list", rich_help_panel="Client")
def list_agents_cmd():
    """List locally installed agents and their setup status."""
    _show_agent_scan()


@app.command("setup", rich_help_panel="Client")
def setup_cmd():
    """Interactive terminal dashboard for managing local agents."""
    from nativeagents.client.cli_tui import launch_tui

    launch_tui()


def version_callback(value: bool):
    if value:
        version()
        raise typer.Exit()


def verbose_callback(value: bool):
    global VERBOSE_MODE
    VERBOSE_MODE = value
    return value


def show_banner():
    """Show a startup banner."""
    banner_text = """
[bold blue]   ___                              ___                          _       [/bold blue]
[bold blue]  / _ \\ _ __    ___  _ __           /   \\  __ _   ___  _ __   | |_  ___ [/bold blue]
[bold blue] | | | | '_ \\  / _ \\| '_ \\         / /\\ / / _` | / _ \\| '_ \\  | __|/ __|[/bold blue]
[bold blue] | |_| | |_) ||  __/| | | |       / /_// | (_| ||  __/| | | | | |_\\__ \\[/bold blue]
[bold blue]  \\___/| .__/  \\___||_| |_|      /___,'   \\__, | \\___||_| |_|  \\__|___/[/bold blue]
[bold blue]       |_|                              |___/                        [/bold blue]

[bold cyan]Terminal-first local LLM collaboration[/bold cyan]
[dim]   Run role-specialized agents locally and coordinate them from the terminal[/dim]
"""
    console.print(Panel(banner_text.strip(), border_style="blue", expand=False))


@app.callback()
def main(
    ctx: typer.Context,
    version_flag: Optional[bool] = typer.Option(
        None, "--version", callback=version_callback, is_eager=True, help="Show version and exit"
    ),
    verbose: bool = typer.Option(
        False, "--verbose", "-v", callback=verbose_callback, help="Enable verbose output"
    ),
    log_level: str = typer.Option("INFO", "--log-level", help="Set the logging level"),
    no_banner: bool = typer.Option(False, "--no-banner", help="Don't show the startup banner"),
):
    """
    [bold blue]NativeAgents[/bold blue] - terminal-first multi-agent workflows.
    """
    setup_logging(log_level, verbose)

    if ctx.invoked_subcommand is None:
        from nativeagents.client.cli_tui import launch_tui

        launch_tui()
        raise typer.Exit(0)

    if not no_banner:
        show_banner()


def _show_agent_scan():
    """Scan machine for agents and show readiness status."""
    from nativeagents.client.daemon import read_daemon_pid
    from nativeagents.client.daemon_config import load_config, read_status
    from nativeagents.client.plugin_registry import registry

    console.print("\n[bold blue]NativeAgents[/bold blue] - scanning for agents...\n")

    scan = registry.scan_agents()

    table = Table(box=box.SIMPLE)
    table.add_column("Agent", style="cyan")
    table.add_column("Status")
    table.add_column("Notes", style="dim")

    installed_count = 0
    ready_count = 0
    for agent in scan:
        if agent["installed"]:
            installed_count += 1
            if agent["ready"]:
                ready_count += 1
                status = "[green]ready[/green]"
            else:
                status = "[yellow]needs setup[/yellow]"
            notes = agent["message"]
            if agent["path"] and agent["ready"]:
                notes = agent["path"]
        else:
            status = "[dim]not installed[/dim]"
            notes = agent["install_command"]
        table.add_row(agent["label"], status, notes)

    console.print(table)

    cfg = load_config()
    if cfg.agents:
        console.print(f"[dim]{len(cfg.agents)} agent(s) configured[/dim]")
        for agent in cfg.agents:
            net_label = f"-> {agent.network}" if agent.network else "(local)"
            path_label = f" [dim]{agent.path}[/dim]" if agent.path else ""
            console.print(f"  [cyan]{agent.name}[/cyan] ({agent.type}) {net_label}{path_label}")
        console.print()

    pid = read_daemon_pid()
    if pid:
        console.print(f"[green]Daemon running[/green] (PID {pid})")
        status_data = read_status()
        if status_data and "agents" in status_data:
            for name, info in status_data["agents"].items():
                state = info.get("state", "unknown")
                net = info.get("network", info.get("workspace", ""))
                console.print(f"  [cyan]{name}[/cyan] - {state} {net}")
        console.print()

    if installed_count == 0:
        console.print("Install an agent: [bold]nativeagents install claude[/bold]")
    elif ready_count > 0 and not cfg.agents:
        ready_names = [agent["name"] for agent in scan if agent["ready"]]
        console.print(f"Create an agent:  [bold]nativeagents create {ready_names[0]}[/bold]")
    elif cfg.agents and not pid:
        console.print("Start agents:     [bold]nativeagents up[/bold]")
    elif not pid:
        not_ready = [agent for agent in scan if agent["installed"] and not agent["ready"]]
        if not_ready:
            console.print(f"Setup needed:     {not_ready[0]['message']}")
    console.print()


def cli_main():
    """Entry point for the CLI."""
    try:
        app()
    except KeyboardInterrupt:
        console.print("\n[yellow]Goodbye![/yellow]")
        sys.exit(0)
    except Exception as e:
        console.print(f"[red]Unexpected error: {e}[/red]")
        sys.exit(1)


if __name__ == "__main__":
    cli_main()
