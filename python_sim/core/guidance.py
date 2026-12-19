"""Virtual signboard controller and PA voice trigger (pyttsx3).

For every junction the guidance layer computes the recommended next-hop arrow
(GO LEFT / GO RIGHT / STRAIGHT / DO NOT ENTER) relative to the direction the crowd
arrives from. Voice announcements are queued to a background thread so that PA
speech never blocks the simulation tick, and are emitted only when a junction's
primary arrow changes.
"""
from __future__ import annotations

import math
import queue
import threading
from typing import Optional

import networkx as nx

from core.dfer_router import RED

ARROW_LEFT = "GO LEFT"
ARROW_RIGHT = "GO RIGHT"
ARROW_STRAIGHT = "STRAIGHT"
ARROW_BLOCKED = "DO NOT ENTER"

STRAIGHT_TOLERANCE_DEG = 30.0


def _junctions(G: nx.Graph) -> list[str]:
    return [n for n, d in G.nodes(data=True) if d["type"] == "junction"]


def turn_arrow(G: nx.Graph, inbound: Optional[str], junction: str, outbound: str) -> str:
    """Classify the turn from inbound -> junction -> outbound.

    Canvas y grows downward, so a positive cross product is a clockwise (right) turn.
    """
    if inbound is None:
        return ARROW_STRAIGHT
    x0, y0 = G.nodes[inbound]["x"], G.nodes[inbound]["y"]
    x1, y1 = G.nodes[junction]["x"], G.nodes[junction]["y"]
    x2, y2 = G.nodes[outbound]["x"], G.nodes[outbound]["y"]
    ax, ay = x1 - x0, y1 - y0
    bx, by = x2 - x1, y2 - y1
    cross = ax * by - ay * bx
    dot = ax * bx + ay * by
    angle = math.degrees(math.atan2(cross, dot))
    if abs(angle) <= STRAIGHT_TOLERANCE_DEG:
        return ARROW_STRAIGHT
    return ARROW_RIGHT if angle > 0 else ARROW_LEFT


def junction_signage(G: nx.Graph, router, junction: str, inbound: Optional[str]) -> dict:
    """Primary arrow + blocked corridors for one junction."""
    blocked = [nb for nb in G.neighbors(junction) if G.edges[junction, nb]["status"] == RED]
    nxt = router.next_hop(G, junction, previous=inbound)
    if nxt is None or nxt == inbound:
        arrow = ARROW_BLOCKED
    else:
        arrow = turn_arrow(G, inbound, junction, nxt)
    return {"arrow": arrow, "next": nxt, "blocked": blocked, "inbound": inbound}


class PAAnnouncer:
    """Speaks guidance text with pyttsx3 on a daemon thread (offline, no API key).

    If pyttsx3 or a speech backend is unavailable the announcer disables itself and
    the simulation continues silently.
    """

    def __init__(self, rate: int = 170, volume: float = 1.0) -> None:
        self.rate = rate
        self.volume = volume
        self.muted = False
        self.available: Optional[bool] = None  # None until the worker initialises the engine
        self.last_error: Optional[str] = None
        self._queue: "queue.Queue[Optional[str]]" = queue.Queue(maxsize=100)
        self._thread = threading.Thread(target=self._run, name="pa-announcer", daemon=True)
        self._thread.start()

    def speak(self, text: str) -> None:
        if self.muted or self.available is False:
            return
        try:
            self._queue.put_nowait(text)
        except queue.Full:
            pass  # drop stale announcements rather than blocking the simulation

    def _run(self) -> None:
        try:
            import pyttsx3  # imported lazily so the simulation runs without audio support

            engine = pyttsx3.init()
            engine.setProperty("rate", self.rate)
            engine.setProperty("volume", self.volume)
            self.available = True
        except Exception as exc:  # no pyttsx3 or no audio backend
            self.available = False
            self.last_error = str(exc)
            return

        while True:
            text = self._queue.get()
            if text is None:
                break
            try:
                engine.say(text)
                engine.runAndWait()
            except Exception as exc:
                self.last_error = str(exc)

    def close(self) -> None:
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            pass


class Guidance:
    """Maintains the virtual signboard state for every junction."""

    def __init__(self, G: nx.Graph, router, pa: Optional[PAAnnouncer] = None, spawn_node: Optional[str] = None) -> None:
        self.router = router
        self.pa = pa
        self.signs: dict[str, dict] = {}

        spawn = spawn_node or G.graph["spawn_node"]
        paths = nx.single_source_shortest_path(G, spawn)
        # The primary inbound direction for each junction is the hop it is reached from
        # along the shortest route from the spawn room (where most evacuees arrive from).
        self.inbound: dict[str, Optional[str]] = {}
        for j in _junctions(G):
            path = paths.get(j)
            self.inbound[j] = path[-2] if path and len(path) >= 2 else None

    def update(self, G: nx.Graph) -> list[str]:
        """Recompute every signboard; announce junctions whose primary arrow changed."""
        changed: list[str] = []
        for j in _junctions(G):
            info = junction_signage(G, self.router, j, self.inbound[j])
            previous = self.signs.get(j)
            self.signs[j] = info
            if previous is not None and previous["arrow"] != info["arrow"]:
                changed.append(j)
        for j in changed:
            self._announce(G, j)
        return changed

    def _announce(self, G: nx.Graph, junction: str) -> None:
        if self.pa is None:
            return
        arrow = self.signs[junction]["arrow"].lower()
        self.pa.speak(f"Junction {G.nodes[junction]['label']}. {arrow}.")

    def snapshot(self) -> dict[str, dict]:
        return {j: dict(info) for j, info in self.signs.items()}
