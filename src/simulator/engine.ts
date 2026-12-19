import buildingLayout from "../../config/building_layout.json";

export type EdgeStatus = "GREEN" | "YELLOW" | "RED";
export type ArrowDirection = "GO LEFT" | "GO RIGHT" | "STRAIGHT" | "DO NOT ENTER";

export interface SimNode {
  id: string;
  x: number;
  y: number;
  type: "room" | "junction" | "stair" | "exit";
  floor: number;
  label: string;
}

export interface SimEdge {
  id: string;
  source: string;
  target: string;
  length: number;
  max_capacity: number;
  outflow_capacity: number;
  is_accessible: boolean;
  occupancy: number;
  queued: number;
  rho: number;
  queueWait: number;
  arrivalRate: number;
  hazardScore: number;
  status: EdgeStatus;
  statusHoldTimer: number;
  entryTokens: number;
}

export interface SimAgent {
  id: number;
  currentNode: string;
  nextNode: string | null;
  previousNode: string | null;
  onEdge: boolean;
  edgeProgress: number;
  speed: number;
  waitTime: number;
  stallTime: number;
  evacuated: boolean;
  evacuatedAt: number | null;
}

export interface SimEvent {
  id: number;
  time: number;
  message: string;
  kind: "info" | "warning" | "success";
}

export interface HistoryPoint {
  time: number;
  evacuated: number;
  congestion: number;
}

export interface SimulationState {
  nodes: SimNode[];
  edges: SimEdge[];
  agents: SimAgent[];
  smoke: Float32Array;
  ignitionSources: string[];
  time: number;
  accessibleOnly: boolean;
  events: SimEvent[];
  history: HistoryPoint[];
  nextEventId: number;
}

export interface Signboard {
  junction: string;
  inbound: string | null;
  next: string | null;
  arrow: ArrowDirection;
  blocked: string[];
}

const CANVAS = buildingLayout.meta.canvas;
const CELL_SIZE = buildingLayout.meta.hazard_cell_units;
const ROWS = Math.ceil(CANVAS.height / CELL_SIZE);
const COLS = Math.ceil(CANVAS.width / CELL_SIZE);
const WALKING_SPEED = buildingLayout.meta.walking_speed_mps;
const SPAWN = buildingLayout.meta.spawn_node;
const YELLOW_RHO = 0.7;
const GREEN_RHO = 0.5;
const MAX_HAZARD = 1;
const HAZARD_CONFIRM = 0.5;
const HAZARD_CLEAR = 0.2;

export const MAP_SIZE = { width: CANVAS.width, height: CANVAS.height };
export const SPAWN_NODE = SPAWN;
export const SIM_NODES: SimNode[] = buildingLayout.nodes.map((node) => ({
  ...node,
  type: node.type as SimNode["type"],
}));

function createEdges(): SimEdge[] {
  return buildingLayout.edges.map((edge) => ({
    ...edge,
    occupancy: 0,
    queued: 0,
    rho: 0,
    queueWait: 0,
    arrivalRate: 0,
    hazardScore: 0,
    status: "GREEN",
    statusHoldTimer: 0,
    entryTokens: 0,
  }));
}

function addEvent(
  state: SimulationState,
  message: string,
  kind: SimEvent["kind"] = "info",
): void {
  state.events.unshift({
    id: state.nextEventId++,
    time: state.time,
    message,
    kind,
  });
  state.events = state.events.slice(0, 10);
}

function edgeBetween(
  edges: SimEdge[],
  a: string,
  b: string,
): SimEdge | undefined {
  return edges.find(
    (edge) =>
      (edge.source === a && edge.target === b) ||
      (edge.source === b && edge.target === a),
  );
}

function neighbors(edges: SimEdge[], node: string): string[] {
  return edges.flatMap((edge) =>
    edge.source === node
      ? [edge.target]
      : edge.target === node
        ? [edge.source]
        : [],
  );
}

function isNavigable(
  edge: SimEdge,
  accessibleOnly: boolean,
): boolean {
  return edge.status !== "RED" && (!accessibleOnly || edge.is_accessible);
}

function edgeCost(edge: SimEdge): number {
  const queueDelay = edge.queueWait + 10 * edge.rho ** 2;
  const smokePenalty = edge.hazardScore * 100;
  return edge.length + 2 * queueDelay + 3 * smokePenalty;
}

function heuristic(a: SimNode, b: SimNode): number {
  const metersPerUnit = buildingLayout.meta.meters_per_unit;
  return Math.hypot(a.x - b.x, a.y - b.y) * metersPerUnit;
}

export function findBestPath(
  state: SimulationState,
  source: string,
  avoidFirst?: string,
): { path: string[]; cost: number } | null {
  const sourceNode = SIM_NODES.find((node) => node.id === source);
  if (!sourceNode) return null;

  const exits = SIM_NODES.filter((node) => node.type === "exit");
  if (sourceNode.type === "exit") return { path: [source], cost: 0 };

  const open = new Set([source]);
  const costs = new Map([[source, 0]]);
  const parents = new Map<string, string>();
  const estimates = new Map([
    [source, Math.min(...exits.map((exit) => heuristic(sourceNode, exit)))],
  ]);
  const closed = new Set<string>();

  while (open.size > 0) {
    let current: string | undefined;
    let currentEstimate = Number.POSITIVE_INFINITY;
    for (const candidate of open) {
      const estimate = estimates.get(candidate) ?? Number.POSITIVE_INFINITY;
      if (estimate < currentEstimate) {
        current = candidate;
        currentEstimate = estimate;
      }
    }
    if (!current) break;

    const currentNode = SIM_NODES.find((node) => node.id === current);
    if (currentNode?.type === "exit") {
      const path = [current];
      let parent = parents.get(current);
      while (parent) {
        path.unshift(parent);
        parent = parents.get(parent);
      }
      return { path, cost: costs.get(current) ?? 0 };
    }

    open.delete(current);
    closed.add(current);

    for (const next of neighbors(state.edges, current)) {
      if (current === source && next === avoidFirst) continue;
      const edge = edgeBetween(state.edges, current, next);
      if (!edge || !isNavigable(edge, state.accessibleOnly) || closed.has(next)) {
        continue;
      }
      const nextCost = (costs.get(current) ?? 0) + edgeCost(edge);
      if (nextCost >= (costs.get(next) ?? Number.POSITIVE_INFINITY)) continue;

      const nextNode = SIM_NODES.find((node) => node.id === next);
      if (!nextNode) continue;
      costs.set(next, nextCost);
      parents.set(next, current);
      const remaining = Math.min(...exits.map((exit) => heuristic(nextNode, exit)));
      estimates.set(next, nextCost + remaining);
      open.add(next);
    }
  }
  return null;
}

export function chooseNextHop(
  state: SimulationState,
  node: string,
  previous: string | null = null,
  pending: Map<string, number> = new Map(),
): string | null {
  const candidates = neighbors(state.edges, node)
    .filter((next) => next !== previous)
    .flatMap((next) => {
      const edge = edgeBetween(state.edges, node, next);
      if (!edge || !isNavigable(edge, state.accessibleOnly)) return [];
      const remaining = findBestPath(state, next, node);
      if (!remaining) return [];
      return [{ next, edge, cost: edgeCost(edge) + remaining.cost }];
    })
    .sort((a, b) => a.cost - b.cost || a.next.localeCompare(b.next));

  if (candidates.length === 0) {
    const reverse = previous ? edgeBetween(state.edges, node, previous) : undefined;
    return reverse && isNavigable(reverse, state.accessibleOnly) ? previous : null;
  }

  if (candidates[0].edge.status === "GREEN") return candidates[0].next;
  const limit = candidates[0].cost * 1.25 + 5;
  const alternatives = candidates.filter((candidate) => candidate.cost <= limit);
  alternatives.sort((a, b) => {
    const greenPreference =
      Number(a.edge.status !== "GREEN") - Number(b.edge.status !== "GREEN");
    const loadA =
      (a.edge.occupancy + a.edge.queued + (pending.get(a.edge.id) ?? 0)) /
      a.edge.max_capacity;
    const loadB =
      (b.edge.occupancy + b.edge.queued + (pending.get(b.edge.id) ?? 0)) /
      b.edge.max_capacity;
    return greenPreference || loadA - loadB || a.cost - b.cost;
  });
  return alternatives[0]?.next ?? null;
}

function updateSmoke(state: SimulationState, dt: number): void {
  if (dt <= 0) return;
  const diffusion = 1.2;
  const decay = 0.02;
  const injection = 5;
  const steps = Math.max(1, Math.ceil((diffusion * dt * 4) / 0.2));
  const step = dt / steps;
  let grid = state.smoke;

  for (let iteration = 0; iteration < steps; iteration += 1) {
    const next = new Float32Array(grid.length);
    for (let row = 0; row < ROWS; row += 1) {
      for (let col = 0; col < COLS; col += 1) {
        const index = row * COLS + col;
        const value = grid[index];
        const top = grid[Math.max(0, row - 1) * COLS + col];
        const bottom = grid[Math.min(ROWS - 1, row + 1) * COLS + col];
        const left = grid[row * COLS + Math.max(0, col - 1)];
        const right = grid[row * COLS + Math.min(COLS - 1, col + 1)];
        next[index] =
          (value + step * diffusion * (top + bottom + left + right - 4 * value)) *
          (1 - decay * step);
      }
    }
    for (const nodeId of state.ignitionSources) {
      const node = SIM_NODES.find((candidate) => candidate.id === nodeId);
      if (!node) continue;
      const row = Math.min(ROWS - 1, Math.floor(node.y / CELL_SIZE));
      const col = Math.min(COLS - 1, Math.floor(node.x / CELL_SIZE));
      const index = row * COLS + col;
      next[index] += step * injection;
    }
    for (let index = 0; index < next.length; index += 1) {
      next[index] = Math.min(MAX_HAZARD, Math.max(0, next[index]));
    }
    grid = next;
  }
  state.smoke = grid;

  for (const edge of state.edges) {
    const from = SIM_NODES.find((node) => node.id === edge.source);
    const to = SIM_NODES.find((node) => node.id === edge.target);
    if (!from || !to) continue;
    let peak = 0;
    for (let sample = 0; sample < 12; sample += 1) {
      const ratio = sample / 11;
      const x = from.x + (to.x - from.x) * ratio;
      const y = from.y + (to.y - from.y) * ratio;
      const row = Math.min(ROWS - 1, Math.floor(y / CELL_SIZE));
      const col = Math.min(COLS - 1, Math.floor(x / CELL_SIZE));
      peak = Math.max(peak, grid[row * COLS + col]);
    }
    edge.hazardScore = peak;
    if (peak >= HAZARD_CONFIRM && edge.status !== "RED") {
      edge.status = "RED";
      edge.statusHoldTimer = 0;
      addEvent(state, `${edge.id} closed — smoke detected; route blocked`, "warning");
    } else if (edge.status === "RED" && peak < HAZARD_CLEAR) {
      edge.status = "YELLOW";
      edge.statusHoldTimer = 0;
      addEvent(state, `${edge.id} smoke cleared; corridor under review`, "info");
    }
  }
}

export function createSimulation(population = 60): SimulationState {
  const state: SimulationState = {
    nodes: SIM_NODES,
    edges: createEdges(),
    agents: Array.from({ length: population }, (_, id) => ({
      id,
      currentNode: SPAWN,
      nextNode: null,
      previousNode: null,
      onEdge: false,
      edgeProgress: 0,
      speed: 1 + Math.random() * 0.5,
      waitTime: 0,
      stallTime: 0,
      evacuated: false,
      evacuatedAt: null,
    })),
    smoke: new Float32Array(ROWS * COLS),
    ignitionSources: [],
    time: 0,
    accessibleOnly: false,
    events: [],
    history: [],
    nextEventId: 1,
  };
  addEvent(state, `Simulation initialized with ${population} evacuees`, "success");
  return state;
}

export function setAccessibleRouting(
  current: SimulationState,
  accessibleOnly: boolean,
): SimulationState {
  return { ...current, accessibleOnly };
}

export function igniteAtNode(
  current: SimulationState,
  nodeId: string,
): SimulationState {
  if (!SIM_NODES.some((node) => node.id === nodeId)) return current;
  const state: SimulationState = {
    ...current,
    edges: current.edges.map((edge) => ({ ...edge })),
    ignitionSources: current.ignitionSources.includes(nodeId)
      ? current.ignitionSources
      : [...current.ignitionSources, nodeId],
    events: [...current.events],
    nextEventId: current.nextEventId,
    smoke: new Float32Array(current.smoke),
  };
  const node = SIM_NODES.find((candidate) => candidate.id === nodeId);
  if (node) {
    const row = Math.min(ROWS - 1, Math.floor(node.y / CELL_SIZE));
    const col = Math.min(COLS - 1, Math.floor(node.x / CELL_SIZE));
    state.smoke[row * COLS + col] = 1;
  }
  updateSmoke(state, 0);
  for (const edge of state.edges) {
    if (edge.hazardScore >= HAZARD_CONFIRM && edge.status !== "RED") {
      edge.status = "RED";
      edge.statusHoldTimer = 0;
    }
  }
  addEvent(state, `Fire scenario triggered near ${node?.label ?? nodeId}`, "warning");
  return state;
}

export function stepSimulation(
  current: SimulationState,
  dt = 0.5,
): SimulationState {
  const state: SimulationState = {
    ...current,
    edges: current.edges.map((edge) => ({ ...edge })),
    agents: current.agents.map((agent) => ({ ...agent })),
    events: [...current.events],
    history: [...current.history],
    smoke: new Float32Array(current.smoke),
    time: current.time + dt,
  };

  updateSmoke(state, dt);

  const edgeOccupancy = new Map<string, number>();
  const edgeQueue = new Map<string, number>();
  for (const agent of state.agents) {
    if (agent.evacuated || !agent.nextNode) continue;
    const edge = edgeBetween(state.edges, agent.currentNode, agent.nextNode);
    if (!edge) continue;
    const key = edge.id;
    if (agent.onEdge) {
      edgeOccupancy.set(key, (edgeOccupancy.get(key) ?? 0) + 1);
    } else {
      edgeQueue.set(key, (edgeQueue.get(key) ?? 0) + 1);
    }
  }
  for (const edge of state.edges) {
    edge.occupancy = edgeOccupancy.get(edge.id) ?? 0;
    edge.queued = edgeQueue.get(edge.id) ?? 0;
    edge.rho = edge.occupancy / edge.max_capacity;
    edge.entryTokens = Math.min(
      edge.entryTokens + edge.outflow_capacity * dt,
      Math.max(1, 2 * edge.outflow_capacity),
    );
  }

  const arrivals = new Map<string, number>();
  for (const agent of state.agents) {
    if (agent.evacuated || !agent.onEdge || !agent.nextNode) continue;
    const edge = edgeBetween(state.edges, agent.currentNode, agent.nextNode);
    if (!edge) continue;
    const speedFactor = Math.max(0.35, 1 - 0.65 * Math.min(1, edge.rho));
    const effectiveSpeed = agent.speed * speedFactor;
    agent.edgeProgress += (effectiveSpeed * dt) / edge.length;
    if (effectiveSpeed < 0.9 * agent.speed) {
      agent.waitTime += dt;
      agent.stallTime += dt;
    } else {
      agent.stallTime = 0;
    }
    if (agent.edgeProgress >= 1) {
      const reached = agent.nextNode;
      agent.previousNode = agent.currentNode;
      agent.currentNode = reached;
      agent.nextNode = null;
      agent.onEdge = false;
      agent.edgeProgress = 0;
      arrivals.set(reached, (arrivals.get(reached) ?? 0) + 1);
      if (SIM_NODES.find((node) => node.id === reached)?.type === "exit") {
        agent.evacuated = true;
        agent.evacuatedAt = state.time;
        addEvent(state, `Evacuee ${agent.id + 1} reached ${reached}`, "success");
      }
    }
  }

  const pending = new Map<string, number>();
  const demand = new Map<string, number>();
  for (const agent of state.agents) {
    if (agent.evacuated || agent.onEdge) continue;
    if (!agent.nextNode) {
      const next = chooseNextHop(state, agent.currentNode, agent.previousNode, pending);
      if (!next) {
        agent.waitTime += dt;
        agent.stallTime += dt;
        continue;
      }
      agent.nextNode = next;
      const selectedEdge = edgeBetween(state.edges, agent.currentNode, next);
      if (selectedEdge) {
        demand.set(selectedEdge.id, (demand.get(selectedEdge.id) ?? 0) + 1);
        pending.set(selectedEdge.id, (pending.get(selectedEdge.id) ?? 0) + 1);
      }
    }

    const edge = edgeBetween(state.edges, agent.currentNode, agent.nextNode);
    if (!edge) {
      agent.nextNode = null;
      continue;
    }
    if (edge.status === "RED") {
      agent.nextNode = null;
      agent.waitTime += dt;
      agent.stallTime += dt;
      continue;
    }
    if (
      edge.entryTokens >= 1 &&
      (edgeOccupancy.get(edge.id) ?? 0) < edge.max_capacity
    ) {
      edge.entryTokens -= 1;
      agent.onEdge = true;
      agent.edgeProgress = 0;
      edgeOccupancy.set(edge.id, (edgeOccupancy.get(edge.id) ?? 0) + 1);
    } else {
      agent.waitTime += dt;
      agent.stallTime += dt;
    }
  }

  for (const edge of state.edges) {
    const occupied = edgeOccupancy.get(edge.id) ?? 0;
    const queued = edgeQueue.get(edge.id) ?? 0;
    edge.occupancy = occupied;
    edge.queued = queued;
    edge.rho = occupied / edge.max_capacity;
    edge.queueWait = 0;
    for (const agent of state.agents) {
      if (
        !agent.evacuated &&
        !agent.onEdge &&
        agent.nextNode &&
        edgeBetween(state.edges, agent.currentNode, agent.nextNode)?.id === edge.id
      ) {
        edge.queueWait = Math.max(edge.queueWait, agent.stallTime);
      }
    }
    const rate = (demand.get(edge.id) ?? 0) / dt;
    edge.arrivalRate = 0.8 * edge.arrivalRate + 0.2 * rate;
    if (edge.status === "RED") continue;
    edge.statusHoldTimer += dt;
    if (
      edge.status === "GREEN" &&
      (edge.rho >= YELLOW_RHO ||
        edge.queueWait >= 6 ||
        edge.arrivalRate > edge.outflow_capacity)
    ) {
      edge.status = "YELLOW";
      edge.statusHoldTimer = 0;
      addEvent(state, `${edge.id} congested — rerouting evacuees`, "warning");
    } else if (
      edge.status === "YELLOW" &&
      edge.rho <= GREEN_RHO &&
      edge.statusHoldTimer >= 5
    ) {
      edge.status = "GREEN";
      edge.statusHoldTimer = 0;
      addEvent(state, `${edge.id} congestion eased`, "success");
    }
  }

  const evacuated = state.agents.filter((agent) => agent.evacuated).length;
  const congestion = Math.max(0, ...state.edges.map((edge) => edge.rho));
  const last = state.history[state.history.length - 1];
  if (!last || state.time - last.time >= 2) {
    state.history.push({ time: state.time, evacuated, congestion });
    state.history = state.history.slice(-40);
  }
  return state;
}

function primaryInboundMap(): Map<string, string | null> {
  const parent = new Map<string, string>();
  const visited = new Set([SPAWN]);
  const queue = [SPAWN];
  while (queue.length) {
    const current = queue.shift();
    if (!current) continue;
    for (const next of neighbors(createEdges(), current)) {
      if (visited.has(next)) continue;
      visited.add(next);
      parent.set(next, current);
      queue.push(next);
    }
  }
  return new Map(
    SIM_NODES.filter((node) => node.type === "junction").map((node) => [
      node.id,
      parent.get(node.id) ?? null,
    ]),
  );
}

export function getSignboards(state: SimulationState): Signboard[] {
  const inbound = primaryInboundMap();
  return SIM_NODES.filter((node) => node.type === "junction").map((junction) => {
    const previous = inbound.get(junction.id) ?? null;
    const next = chooseNextHop(state, junction.id, previous);
    const blocked = neighbors(state.edges, junction.id).filter(
      (neighbor) => edgeBetween(state.edges, junction.id, neighbor)?.status === "RED",
    );
    let arrow: ArrowDirection = "DO NOT ENTER";
    if (next && next !== previous) {
      if (!previous) {
        arrow = "STRAIGHT";
      } else {
        const from = SIM_NODES.find((node) => node.id === previous);
        const at = SIM_NODES.find((node) => node.id === junction.id);
        const to = SIM_NODES.find((node) => node.id === next);
        if (from && at && to) {
          const ax = at.x - from.x;
          const ay = at.y - from.y;
          const bx = to.x - at.x;
          const by = to.y - at.y;
          const angle = Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
          arrow =
            Math.abs((angle * 180) / Math.PI) <= 30
              ? "STRAIGHT"
              : angle > 0
                ? "GO RIGHT"
                : "GO LEFT";
        }
      }
    }
    return { junction: junction.id, inbound: previous, next, arrow, blocked };
  });
}

export function statusSummary(state: SimulationState) {
  return {
    evacuated: state.agents.filter((agent) => agent.evacuated).length,
    active: state.agents.filter((agent) => !agent.evacuated).length,
    red: state.edges.filter((edge) => edge.status === "RED").length,
    yellow: state.edges.filter((edge) => edge.status === "YELLOW").length,
    maxDensity: Math.max(0, ...state.edges.map((edge) => edge.rho)),
    averageWait:
      state.agents.length === 0
        ? 0
        : state.agents.reduce((total, agent) => total + agent.waitTime, 0) /
          state.agents.length,
  };
}

export function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function hazardCells(state: SimulationState): { x: number; y: number; value: number }[] {
  const cells: { x: number; y: number; value: number }[] = [];
  for (let index = 0; index < state.smoke.length; index += 1) {
    const value = state.smoke[index];
    if (value > 0.08) {
      cells.push({
        x: (index % COLS) * CELL_SIZE,
        y: Math.floor(index / COLS) * CELL_SIZE,
        value,
      });
    }
  }
  return cells;
}
