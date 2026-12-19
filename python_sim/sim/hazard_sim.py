"""NumPy fire / smoke hazard grid for the SafePath / DFER simulator.

The floor plan is discretised into square cells (``hazard_cell_units`` canvas units
each). Smoke intensity in [0, 1] spreads outward from ignition sources through
explicit diffusion, decays slowly, and is sampled along every corridor to produce
``hazard_score``. Any edge whose score reaches the confirm threshold is marked RED
(No Smoke Entry) and is removed from the navigable graph by the router.
"""
from __future__ import annotations

import math

import networkx as nx
import numpy as np

GREEN = "GREEN"
YELLOW = "YELLOW"
RED = "RED"

CONFIRM_THRESHOLD = 0.50  # intensity at/above which a corridor is a confirmed smoke/fire zone
CLEAR_THRESHOLD = 0.20    # a RED corridor is only released once intensity falls below this
STABILITY_LIMIT = 0.2     # explicit-diffusion stability budget per sub-step (D * dt * 4)


class HazardSim:
    def __init__(
        self,
        G: nx.Graph,
        diffusion: float = 1.2,      # cells^2 per second: how fast smoke spreads
        decay: float = 0.02,         # fraction lost per second (ventilation)
        injection: float = 5.0,      # intensity per second added at an ignition source
        confirm: float = CONFIRM_THRESHOLD,
        clear: float = CLEAR_THRESHOLD,
        samples_per_edge: int = 12,
    ) -> None:
        self.G = G
        canvas = G.graph["canvas"]
        self.cell = float(G.graph["hazard_cell_units"])
        self.rows = int(math.ceil(canvas["height"] / self.cell))
        self.cols = int(math.ceil(canvas["width"] / self.cell))

        self.diffusion = diffusion
        self.decay = decay
        self.injection = injection
        self.confirm = confirm
        self.clear = clear
        self.samples = samples_per_edge

        self.grid = np.zeros((self.rows, self.cols), dtype=float)
        self.sources: dict[tuple[int, int], float] = {}  # (row, col) -> strength multiplier

    # ------------------------------------------------------------------ sources
    def to_cell(self, x: float, y: float) -> tuple[int, int]:
        """Map canvas coordinates to (row, col), clamped to the grid."""
        col = min(max(int(x // self.cell), 0), self.cols - 1)
        row = min(max(int(y // self.cell), 0), self.rows - 1)
        return row, col

    def ignite(self, x: float, y: float, strength: float = 1.0) -> None:
        """Start a fire/smoke source at canvas coordinates (x, y)."""
        row, col = self.to_cell(x, y)
        self.sources[(row, col)] = float(strength)
        self.grid[row, col] = max(self.grid[row, col], min(1.0, strength))

    def ignite_node(self, node: str, strength: float = 1.0) -> None:
        """Start a fire/smoke source at a graph node's location."""
        data = self.G.nodes[node]
        self.ignite(data["x"], data["y"], strength)

    def extinguish(self) -> None:
        """Stop all sources; existing smoke then decays."""
        self.sources.clear()

    def reset(self) -> None:
        """Clear the grid and all sources."""
        self.grid[:] = 0.0
        self.sources.clear()

    # --------------------------------------------------------------- dynamics
    @staticmethod
    def _laplacian(g: np.ndarray) -> np.ndarray:
        padded = np.pad(g, 1, mode="edge")  # no-flux walls
        return (
            padded[:-2, 1:-1]
            + padded[2:, 1:-1]
            + padded[1:-1, :-2]
            + padded[1:-1, 2:]
            - 4.0 * g
        )

    def step_hazard(self, dt: float) -> None:
        """Advance smoke spread by dt seconds (sub-stepped for numerical stability)."""
        if dt <= 0:
            return
        n = max(1, int(math.ceil(self.diffusion * dt * 4.0 / STABILITY_LIMIT)))
        h = dt / n
        g = self.grid
        for _ in range(n):
            g = g + h * self.diffusion * self._laplacian(g)
            for (row, col), strength in self.sources.items():
                g[row, col] += h * self.injection * strength
            g = g * (1.0 - self.decay * h)
            np.clip(g, 0.0, 1.0, out=g)
        self.grid = g

    # ------------------------------------------------------- graph coupling
    def get_edge_hazard(self, u: str, v: str) -> float:
        """Maximum smoke intensity sampled along the corridor between nodes u and v."""
        x0, y0 = self.G.nodes[u]["x"], self.G.nodes[u]["y"]
        x1, y1 = self.G.nodes[v]["x"], self.G.nodes[v]["y"]
        t = np.linspace(0.0, 1.0, self.samples)
        xs = x0 + (x1 - x0) * t
        ys = y0 + (y1 - y0) * t
        rows = np.clip((ys // self.cell).astype(int), 0, self.rows - 1)
        cols = np.clip((xs // self.cell).astype(int), 0, self.cols - 1)
        return float(self.grid[rows, cols].max())

    def apply_to_graph(self) -> list[tuple[str, str, str]]:
        """Write hazard_score onto every edge and flip confirmed-smoke edges to RED.

        Returns the list of (u, v, new_status) transitions caused by the hazard.
        """
        transitions: list[tuple[str, str, str]] = []
        for u, v, d in self.G.edges(data=True):
            score = self.get_edge_hazard(u, v)
            d["hazard_score"] = score
            if score >= self.confirm and d["status"] != RED:
                d["status"] = RED
                d["status_hold_timer"] = 0.0
                transitions.append((u, v, RED))
            elif d["status"] == RED and score < self.clear:
                # Hazard has cleared: release conservatively to YELLOW, the router's hysteresis
                # then decides when the corridor returns to GREEN.
                d["status"] = YELLOW
                d["status_hold_timer"] = 0.0
                transitions.append((u, v, YELLOW))
        return transitions

    def confirmed_mask(self) -> np.ndarray:
        """Boolean grid of cells currently at or above the confirm threshold."""
        return self.grid >= self.confirm
