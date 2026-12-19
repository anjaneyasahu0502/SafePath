"""NetworkX loader and updater for the SafePath / DFER building graph G = (V, E).

Reads ``config/building_layout.json`` (the single source of truth shared with the
static web simulator) and attaches the live, per-tick edge attributes used by the
hazard, routing, agent and guidance modules:

    occupancy, rho, queue_wait, arrival_rate, hazard_score, status, status_hold_timer
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import networkx as nx

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_LAYOUT_PATH = PROJECT_ROOT / "config" / "building_layout.json"

NODE_TYPES = {"room", "junction", "stair", "exit"}


def load_layout(path: str | Path = DEFAULT_LAYOUT_PATH) -> dict:
    """Read the building layout JSON from disk."""
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def validate_layout(layout: dict) -> None:
    """Raise ValueError if the layout is structurally invalid."""
    node_ids: set[str] = set()
    for node in layout["nodes"]:
        if node["type"] not in NODE_TYPES:
            raise ValueError(f"Node {node['id']} has unknown type {node['type']!r}")
        if node["id"] in node_ids:
            raise ValueError(f"Duplicate node id {node['id']!r}")
        node_ids.add(node["id"])

    for edge in layout["edges"]:
        if edge["source"] not in node_ids or edge["target"] not in node_ids:
            raise ValueError(f"Edge {edge.get('id')} references an unknown node")
        if edge["source"] == edge["target"]:
            raise ValueError(f"Edge {edge.get('id')} is a self-loop")
        if edge["length"] <= 0 or edge["max_capacity"] <= 0 or edge["outflow_capacity"] <= 0:
            raise ValueError(f"Edge {edge.get('id')} has non-positive length/capacity")


def build_graph(layout: dict) -> nx.Graph:
    """Build the undirected NetworkX graph G = (V, E) with live edge attributes."""
    validate_layout(layout)
    meta = layout["meta"]

    G = nx.Graph()
    G.graph.update(
        name=meta["name"],
        meters_per_unit=float(meta["meters_per_unit"]),
        canvas=dict(meta["canvas"]),
        hazard_cell_units=float(meta["hazard_cell_units"]),
        spawn_node=meta["spawn_node"],
        walking_speed_mps=float(meta["walking_speed_mps"]),
    )

    for node in layout["nodes"]:
        G.add_node(
            node["id"],
            x=float(node["x"]),
            y=float(node["y"]),
            type=node["type"],
            floor=int(node.get("floor", 1)),
            label=node.get("label", node["id"]),
            incoming_rate=0.0,  # smoothed agents arriving at this node per second
        )

    for edge in layout["edges"]:
        G.add_edge(
            edge["source"],
            edge["target"],
            id=edge.get("id", f"{edge['source']}-{edge['target']}"),
            length=float(edge["length"]),              # metres (D(P) base)
            max_capacity=int(edge["max_capacity"]),    # max occupants
            outflow_capacity=float(edge["outflow_capacity"]),  # agents / second
            is_accessible=bool(edge["is_accessible"]),
            # --- live dynamic attributes ---
            occupancy=0,       # agents physically inside the corridor
            queued=0,          # agents waiting at the junction to enter it
            rho=0.0,
            queue_wait=0.0,
            arrival_rate=0.0,
            hazard_score=0.0,
            status="GREEN",
            status_hold_timer=0.0,
            entry_tokens=0.0,  # token bucket that limits how fast agents may enter
        )
    return G


def load_building_graph(path: str | Path = DEFAULT_LAYOUT_PATH) -> nx.Graph:
    """Convenience: read config/building_layout.json and return the graph."""
    return build_graph(load_layout(path))


def exits(G: nx.Graph) -> list[str]:
    """Approved evacuation exits."""
    return [n for n, d in G.nodes(data=True) if d["type"] == "exit"]


def junctions(G: nx.Graph) -> list[str]:
    """Junction nodes (where signboards and routing decisions live)."""
    return [n for n, d in G.nodes(data=True) if d["type"] == "junction"]


def node_position(G: nx.Graph, node: str) -> tuple[float, float]:
    return G.nodes[node]["x"], G.nodes[node]["y"]


def euclid_m(G: nx.Graph, a: str, b: str) -> float:
    """Straight-line distance between two nodes in metres."""
    (x0, y0), (x1, y1) = node_position(G, a), node_position(G, b)
    return math.hypot(x1 - x0, y1 - y0) * G.graph["meters_per_unit"]


def reset_occupancy(G: nx.Graph) -> None:
    """Zero the occupancy counter on every edge before recounting agents."""
    for _, _, d in G.edges(data=True):
        d["occupancy"] = 0


def update_edge_metrics(G: nx.Graph) -> None:
    """Recompute the density ratio rho = current occupancy / max capacity for every edge."""
    for _, _, d in G.edges(data=True):
        d["rho"] = d["occupancy"] / d["max_capacity"]


if __name__ == "__main__":
    graph = load_building_graph()
    print(f"{graph.graph['name']}: |V|={graph.number_of_nodes()} |E|={graph.number_of_edges()}")
    print("exits:", exits(graph), "junctions:", junctions(graph))
