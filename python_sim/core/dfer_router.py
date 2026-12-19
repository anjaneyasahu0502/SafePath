"""DFER routing core: safety filter, Modified A*, hysteresis and forward rerouting.

Stages implemented here (see the blueprint, section 2):

  Stage 1  Safety filtering      - RED (smoke / fire) edges are removed from the navigable view.
  Stage 2  Modified A*           - J(P) = l1*D(P) + l2*Q(P) + l3*H(P), lexicographic priority queue.
  Stage 3  Congestion hysteresis - GREEN -> YELLOW at rho >= 0.70 (or queue_wait >= 6 s);
                                   YELLOW -> GREEN only at rho <= 0.50 AND hold timer >= 5 s.
  Stage 4  Forward rerouting     - junction-to-junction decisions, no backtracking, and crowd
                                   flow split across clear alternatives when a corridor is congested.
"""
from __future__ import annotations

import heapq
import itertools
import math
from typing import Iterable, Optional

import networkx as nx

GREEN = "GREEN"
YELLOW = "YELLOW"
RED = "RED"

QUEUE_RHO_WEIGHT = 10.0    # Q(P): seconds of expected queue delay at full density (rho = 1)
HAZARD_PENALTY_M = 100.0   # H(P): metre-equivalent penalty for a fully smoke-exposed corridor
HEURISTIC_SAFETY = 0.95    # keeps the Euclidean heuristic admissible despite rounding of lengths
SPLIT_TOLERANCE = 1.25     # Stage 4: alternatives within 25% (+ slack) of the best cost share flow
SPLIT_SLACK = 5.0


def _exits(G: nx.Graph) -> list[str]:
    return [n for n, d in G.nodes(data=True) if d["type"] == "exit"]


def _pair(u: str, v: str) -> frozenset:
    return frozenset((u, v))


class DFERRouter:
    def __init__(
        self,
        lambdas: tuple[float, float, float] = (1.0, 2.0, 3.0),
        yellow_rho: float = 0.70,
        green_rho: float = 0.50,
        queue_wait_limit: float = 6.0,
        hold_time: float = 5.0,
        require_accessible: bool = False,
    ) -> None:
        self.l1, self.l2, self.l3 = lambdas
        self.yellow_rho = yellow_rho
        self.green_rho = green_rho
        self.queue_wait_limit = queue_wait_limit
        self.hold_time = hold_time
        self.require_accessible = require_accessible

    # ================================================================ Stage 1
    def safe_view(self, G: nx.Graph) -> nx.graphviews.SubGraph:
        """Navigable view with RED edges (and, optionally, non-accessible edges) removed."""

        def keep(u: str, v: str) -> bool:
            d = G.edges[u, v]
            if d["status"] == RED:
                return False
            if self.require_accessible and not d["is_accessible"]:
                return False
            return True

        return nx.subgraph_view(G, filter_edge=keep)

    # ================================================================ Stage 2
    def edge_components(self, G: nx.Graph, u: str, v: str) -> tuple[float, float, float]:
        """Return (D, Q, H) for the corridor u-v."""
        d = G.edges[u, v]
        D = d["length"]                                            # travel distance (m)
        Q = d["queue_wait"] + QUEUE_RHO_WEIGHT * d["rho"] ** 2     # expected queue delay (s)
        H = d["hazard_score"] * HAZARD_PENALTY_M                   # smoke exposure risk
        return D, Q, H

    def edge_cost(self, G: nx.Graph, u: str, v: str) -> float:
        """Composite cost J(P) = l1*D + l2*Q + l3*H for one corridor."""
        D, Q, H = self.edge_components(G, u, v)
        return self.l1 * D + self.l2 * Q + self.l3 * H

    def _heuristic(self, G: nx.Graph, node: str, targets: Iterable[str]) -> float:
        """Admissible straight-line lower bound to the nearest target (in cost units)."""
        mpu = G.graph["meters_per_unit"]
        x, y = G.nodes[node]["x"], G.nodes[node]["y"]
        best = math.inf
        for t in targets:
            tx, ty = G.nodes[t]["x"], G.nodes[t]["y"]
            best = min(best, math.hypot(tx - x, ty - y) * mpu)
        return self.l1 * HEURISTIC_SAFETY * best

    @staticmethod
    def _reconstruct(parent: dict, node: Optional[str]) -> list[str]:
        path: list[str] = []
        while node is not None:
            path.append(node)
            node = parent[node]
        return path[::-1]

    def modified_astar(
        self,
        G: nx.Graph,
        source: str,
        targets: Iterable[str],
        view: Optional[nx.Graph] = None,
        avoid_first: Optional[str] = None,
    ) -> tuple[Optional[list[str]], float]:
        """Modified A* over the safe view.

        The open set is a lexicographic priority queue ordered by (f = g + h,
        accumulated smoke exposure, insertion counter), so ties on cost are broken
        in favour of the path with less smoke exposure.

        ``avoid_first`` forbids the very first step from ``source`` to that node
        (used to prevent immediate backtracking at a junction).
        """
        targets = set(targets)
        if not targets:
            return None, math.inf
        if source in targets:
            return [source], 0.0
        view = view if view is not None else self.safe_view(G)

        counter = itertools.count()
        best_g: dict[str, float] = {source: 0.0}
        parent: dict[str, Optional[str]] = {source: None}
        open_heap: list[tuple[float, float, int, float, str]] = [
            (self._heuristic(G, source, targets), 0.0, next(counter), 0.0, source)
        ]

        while open_heap:
            _f, exposure, _, g, node = heapq.heappop(open_heap)
            if g > best_g.get(node, math.inf):
                continue
            if node in targets:
                return self._reconstruct(parent, node), g
            for nb in view.neighbors(node):
                if node == source and avoid_first is not None and nb == avoid_first:
                    continue
                step = self.edge_cost(G, node, nb)
                ng = g + step
                if ng < best_g.get(nb, math.inf):
                    best_g[nb] = ng
                    parent[nb] = node
                    _, _, H = self.edge_components(G, node, nb)
                    heapq.heappush(
                        open_heap,
                        (ng + self._heuristic(G, nb, targets), exposure + H, next(counter), ng, nb),
                    )
        return None, math.inf

    def plan_path(self, G: nx.Graph, source: str) -> tuple[Optional[list[str]], float]:
        """Full safe route from ``source`` to the nearest approved exit."""
        return self.modified_astar(G, source, _exits(G), view=self.safe_view(G))

    # ================================================================ Stage 3
    def update_hysteresis(self, G: nx.Graph, dt: float) -> list[tuple[str, str, str]]:
        """Advance the GREEN / YELLOW state machine for every non-RED corridor.

        RED is owned by the hazard simulator and is never touched here.
        Returns the list of (u, v, new_status) transitions.
        """
        changes: list[tuple[str, str, str]] = []
        for u, v, d in G.edges(data=True):
            if d["status"] == RED:
                continue
            d["status_hold_timer"] += dt
            if d["status"] == GREEN:
                congested = (
                    d["rho"] >= self.yellow_rho
                    or d["queue_wait"] >= self.queue_wait_limit
                    or d["arrival_rate"] > d["outflow_capacity"]
                )
                if congested:
                    d["status"] = YELLOW
                    d["status_hold_timer"] = 0.0
                    changes.append((u, v, YELLOW))
            else:  # YELLOW
                if d["rho"] <= self.green_rho and d["status_hold_timer"] >= self.hold_time:
                    d["status"] = GREEN
                    d["status_hold_timer"] = 0.0
                    changes.append((u, v, GREEN))
        return changes

    # ================================================================ Stage 4
    @staticmethod
    def _load(G: nx.Graph, u: str, v: str, pending: dict) -> float:
        d = G.edges[u, v]
        waiting = d.get("queued", 0) + pending.get(_pair(u, v), 0)
        return (d["occupancy"] + waiting) / d["max_capacity"]

    def next_hop(
        self,
        G: nx.Graph,
        node: str,
        previous: Optional[str] = None,
        pending: Optional[dict] = None,
    ) -> Optional[str]:
        """Choose the next junction / exit for an agent standing at ``node``.

        * Never backtracks unless the agent is in a dead end with no other safe corridor.
        * If the best corridor is congested (not GREEN), flow is split across clear
          alternatives whose cost is within tolerance, preferring GREEN then lighter load.
        * Returns None when no safe corridor leads to an exit.
        """
        pending = pending or {}
        view = self.safe_view(G)
        targets = _exits(G)

        candidates: list[tuple[float, str]] = []
        for nb in view.neighbors(node):
            if nb == previous:
                continue
            _, rest = self.modified_astar(G, nb, targets, view=view, avoid_first=node)
            if math.isinf(rest):
                continue
            candidates.append((self.edge_cost(G, node, nb) + rest, nb))

        if not candidates:
            if previous is not None and view.has_edge(node, previous):
                return previous  # forced reversal: the only safe way out of a dead end
            return None

        candidates.sort(key=lambda c: (c[0], c[1]))
        best_cost, best_nb = candidates[0]
        if G.edges[node, best_nb]["status"] == GREEN:
            return best_nb

        # Stage 4 split: congested best path -> spread flow over clear alternatives
        limit = best_cost * SPLIT_TOLERANCE + SPLIT_SLACK
        pool = [c for c in candidates if c[0] <= limit]
        _, choice = min(
            pool,
            key=lambda c: (
                G.edges[node, c[1]]["status"] != GREEN,
                self._load(G, node, c[1], pending),
                c[0],
            ),
        )
        return choice
