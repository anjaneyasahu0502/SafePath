"""Multi-agent crowd movement and queue tracking for the SafePath / DFER simulator.

Expected per-tick order in the engine:

    1. hazard.step_hazard(dt); hazard.apply_to_graph()
    2. step_agents(G, agents, router, dt, t)      # occupancy, movement, queues, arrivals
    3. router.update_hysteresis(G, dt)            # GREEN / YELLOW / RED state machine
    4. guidance.update(G)                         # signboards + PA trigger

Agents slow down as the corridor density rho rises, accumulate wait_time when moving
below walking speed, and count arrivals per edge / junction to detect arrival spikes.
"""
from __future__ import annotations

import random
from collections import defaultdict
from dataclasses import dataclass
from typing import Optional

import networkx as nx

from sim.graph_model import update_edge_metrics

WALKING_TOLERANCE = 0.9   # below this fraction of desired speed an agent counts as stalled
MIN_SPEED_FACTOR = 0.35   # agents never crawl slower than this fraction in a jam
EMA_ALPHA = 0.2           # smoothing for arrival rates
QUEUE_DECAY = 1.0         # seconds of queue wait released per second when a corridor clears


@dataclass
class Agent:
    id: int
    current_node: str
    speed: float = 1.2                    # desired walking speed (m/s)
    next_node: Optional[str] = None       # committed next junction / exit
    previous_node: Optional[str] = None
    on_edge: bool = False                 # True once the agent has entered the corridor
    edge_progress: float = 0.0            # 0.0 - 1.0 along the current corridor
    wait_time: float = 0.0                # cumulative seconds spent below walking speed
    stall_time: float = 0.0               # current continuous stall (drives queue_wait)
    reversals: int = 0                    # backtracking events (should stay 0)
    evacuated: bool = False
    evacuated_at: Optional[float] = None


def spawn_agents(
    G: nx.Graph,
    count: int,
    rng: Optional[random.Random] = None,
    spawn_node: Optional[str] = None,
    speed_range: tuple[float, float] = (1.0, 1.5),
) -> list[Agent]:
    """Create ``count`` agents at the spawn room with randomised walking speeds."""
    rng = rng or random.Random()
    spawn = spawn_node or G.graph["spawn_node"]
    return [
        Agent(id=i, current_node=spawn, speed=rng.uniform(*speed_range))
        for i in range(count)
    ]


def speed_factor(rho: float) -> float:
    """Proportional slow-down: full speed at rho=0, down to MIN_SPEED_FACTOR at rho>=1."""
    return max(MIN_SPEED_FACTOR, 1.0 - (1.0 - MIN_SPEED_FACTOR) * min(max(rho, 0.0), 1.0))


def _stall(a: Agent, dt: float) -> None:
    a.stall_time += dt
    a.wait_time += dt


def _track_motion(a: Agent, effective_speed: float, dt: float) -> None:
    if effective_speed >= WALKING_TOLERANCE * a.speed:
        a.stall_time = 0.0
    else:
        _stall(a, dt)


def _arrive(G: nx.Graph, a: Agent, t: float, arrivals: dict[str, int]) -> None:
    a.previous_node = a.current_node
    a.current_node = a.next_node  # type: ignore[assignment]
    a.next_node = None
    a.on_edge = False
    a.edge_progress = 0.0
    arrivals[a.current_node] += 1
    if G.nodes[a.current_node]["type"] == "exit":
        a.evacuated = True
        a.evacuated_at = t


def step_agents(G: nx.Graph, agents: list[Agent], router, dt: float, t: float = 0.0) -> dict:
    """Advance every agent by one tick of ``dt`` seconds.

    ``router`` must expose ``next_hop(G, node, previous, pending) -> node | None``.
    Returns a small stats dict for logging / KPIs.
    """
    # ---- 1. occupancy snapshot: rho counts people inside the corridor; people queued at the
    #         junction are tracked separately (they drive queue_wait, not density)
    occupancy: dict[frozenset, int] = defaultdict(int)
    queued: dict[frozenset, int] = defaultdict(int)
    for a in agents:
        if a.evacuated or a.next_node is None:
            continue
        key = frozenset((a.current_node, a.next_node))
        if a.on_edge:
            occupancy[key] += 1
        else:
            queued[key] += 1
    on_edge_count = occupancy  # agents physically inside each corridor

    for u, v, d in G.edges(data=True):
        key = frozenset((u, v))
        d["occupancy"] = occupancy.get(key, 0)
        d["queued"] = queued.get(key, 0)
        # token bucket: corridor releases outflow_capacity agents/second (small burst allowed)
        cap = d["outflow_capacity"]
        d["entry_tokens"] = min(d["entry_tokens"] + cap * dt, max(1.0, 2.0 * cap))
    update_edge_metrics(G)

    demand: dict[frozenset, int] = defaultdict(int)     # new agents wanting to enter
    entries: dict[frozenset, int] = defaultdict(int)    # agents that actually entered
    arrivals: dict[str, int] = defaultdict(int)         # agents reaching a node this tick
    pending: dict[frozenset, int] = defaultdict(int)    # route commitments made this tick

    # ---- 2. agents already in a corridor move forward (slowed by density)
    for a in agents:
        if a.evacuated or not a.on_edge:
            continue
        d = G.edges[a.current_node, a.next_node]
        v_eff = a.speed * speed_factor(d["rho"])
        _track_motion(a, v_eff, dt)
        a.edge_progress += v_eff * dt / d["length"]
        if a.edge_progress >= 1.0:
            _arrive(G, a, t, arrivals)

    # ---- 3. agents at a node choose a hop and try to enter the corridor
    for a in agents:
        if a.evacuated or a.on_edge:
            continue

        if a.next_node is None:
            nxt = router.next_hop(G, a.current_node, a.previous_node, pending)
            if nxt is None:  # no safe corridor right now: wait and re-plan next tick
                _stall(a, dt)
                continue
            if a.previous_node is not None and nxt == a.previous_node:
                a.reversals += 1
            a.next_node = nxt
            key = frozenset((a.current_node, nxt))
            demand[key] += 1
            pending[key] += 1

        key = frozenset((a.current_node, a.next_node))
        d = G.edges[a.current_node, a.next_node]

        if d["status"] == "RED":  # corridor closed since commitment: re-plan
            a.next_node = None
            _stall(a, dt)
            continue

        if d["entry_tokens"] >= 1.0 and on_edge_count[key] < d["max_capacity"]:
            d["entry_tokens"] -= 1.0
            a.on_edge = True
            a.edge_progress = 0.0
            on_edge_count[key] += 1
            entries[key] += 1
        else:
            _stall(a, dt)  # queued at the junction

    # ---- 4. queue waits and smoothed arrival rates
    queue: dict[frozenset, float] = {}
    for a in agents:
        if a.evacuated or a.next_node is None:
            continue
        key = frozenset((a.current_node, a.next_node))
        queue[key] = max(queue.get(key, 0.0), a.stall_time)

    for u, v, d in G.edges(data=True):
        key = frozenset((u, v))
        if key in queue:
            d["queue_wait"] = queue[key]
        else:
            d["queue_wait"] = max(0.0, d["queue_wait"] - QUEUE_DECAY * dt)
        rate = demand.get(key, 0) / dt
        d["arrival_rate"] = (1.0 - EMA_ALPHA) * d["arrival_rate"] + EMA_ALPHA * rate

    for n, d in G.nodes(data=True):
        rate = arrivals.get(n, 0) / dt
        d["incoming_rate"] = (1.0 - EMA_ALPHA) * d["incoming_rate"] + EMA_ALPHA * rate

    evacuated = sum(1 for a in agents if a.evacuated)
    return {
        "t": t,
        "evacuated": evacuated,
        "active": len(agents) - evacuated,
        "entries": sum(entries.values()),
        "max_rho": max((d["rho"] for _, _, d in G.edges(data=True)), default=0.0),
    }
