"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  createSimulation,
  findBestPath,
  formatTime,
  getSignboards,
  hazardCells,
  igniteAtNode,
  MAP_SIZE,
  setAccessibleRouting,
  SIM_NODES,
  SPAWN_NODE,
  statusSummary,
  stepSimulation,
  type EdgeStatus,
  type SimEdge,
  type SimNode,
  type SimulationState,
} from "@/simulator/engine";

const EDGE_COLORS: Record<EdgeStatus, string> = {
  GREEN: "#3ad39a",
  YELLOW: "#f4b740",
  RED: "#f06464",
};

const NODE_COLORS: Record<SimNode["type"], string> = {
  room: "#aab5c5",
  junction: "#e5edf8",
  stair: "#b1a1ff",
  exit: "#45dda0",
};

function getEdge(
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

function formatPercent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function subscribeToSpeech(onChange: () => void) {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) {
    return () => {};
  }
  window.speechSynthesis.addEventListener("voiceschanged", onChange);
  return () => window.speechSynthesis.removeEventListener("voiceschanged", onChange);
}

function isSpeechSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    "SpeechSynthesisUtterance" in window
  );
}

function routeAnnouncement(routeSignature: string, isUpdate: boolean): string {
  if (!routeSignature) {
    return "Attention. No safe route is currently available on the building map. Follow instructions from onsite emergency personnel.";
  }
  const stops = routeSignature
    .split(">")
    .slice(1)
    .map((id) => SIM_NODES.find((node) => node.id === id)?.label ?? id);
  const destination = stops.pop() ?? "a safe exit";
  const directions = stops.length
    ? `Proceed through ${stops.join(", then ")} and continue to ${destination}.`
    : `Continue to ${destination}.`;
  return `${isUpdate ? "Attention. Route update. " : "Evacuation guidance. "}Please stay calm and keep moving. ${directions} Follow the active signs and avoid red, closed corridors.`;
}

function KpiCard({
  label,
  value,
  detail,
  accent,
}: {
  label: string;
  value: string;
  detail: string;
  accent: string;
}) {
  return (
    <article className="kpi-card">
      <span className="kpi-accent" style={{ background: accent }} />
      <p className="kpi-label">{label}</p>
      <p className="kpi-value">{value}</p>
      <p className="kpi-detail">{detail}</p>
    </article>
  );
}

function EvacuationChart({ state }: { state: SimulationState }) {
  const width = 300;
  const height = 68;
  const maxTime = Math.max(10, state.history.at(-1)?.time ?? 10);
  const path = state.history
    .map((point, index) => {
      const x =
        state.history.length < 2
          ? 0
          : (index / (state.history.length - 1)) * width;
      const y =
        height -
        (point.evacuated / Math.max(1, state.agents.length)) * (height - 6) -
        3;
      return `${index === 0 ? "M" : "L"}${x},${y}`;
    })
    .join(" ");

  return (
    <div className="chart-wrap">
      <div className="chart-caption">
        <span>Evacuees over time</span>
        <span>{formatTime(Math.min(maxTime, state.time))}</span>
      </div>
      <svg
        className="evacuation-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Evacuees over time"
      >
        <line x1="0" x2={width} y1={height - 2} y2={height - 2} />
        {path && <path d={path} />}
      </svg>
    </div>
  );
}

function EvacuationMap({
  state,
  route,
}: {
  state: SimulationState;
  route: string[];
}) {
  const smoke = useMemo(() => hazardCells(state), [state]);
  const visibleAgents = state.agents.filter((agent) => !agent.evacuated).slice(0, 100);
  const routeEdges = new Set(
    route.slice(1).map((node, index) => {
      const pair = [route[index], node].sort();
      return `${pair[0]}:${pair[1]}`;
    }),
  );
  const routeKey = (a: string, b: string) => {
    const pair = [a, b].sort();
    return `${pair[0]}:${pair[1]}`;
  };
  const nodeById = (id: string) => SIM_NODES.find((node) => node.id === id);

  return (
    <svg
      className="building-map"
      viewBox={`0 0 ${MAP_SIZE.width} ${MAP_SIZE.height}`}
      role="img"
      aria-label="Live building evacuation network"
    >
      <defs>
        <pattern
          id="map-grid"
          width="40"
          height="40"
          patternUnits="userSpaceOnUse"
        >
          <path d="M 40 0 L 0 0 0 40" className="map-grid-line" />
        </pattern>
        <filter id="smoke-blur">
          <feGaussianBlur stdDeviation="3" />
        </filter>
      </defs>
      <rect width={MAP_SIZE.width} height={MAP_SIZE.height} fill="url(#map-grid)" />
      {smoke.map((cell) => (
        <rect
          key={`${cell.x}:${cell.y}`}
          x={cell.x}
          y={cell.y}
          width="10"
          height="10"
          fill="#ef625c"
          opacity={0.12 + cell.value * 0.38}
          filter="url(#smoke-blur)"
          pointerEvents="none"
        />
      ))}
      {state.edges.map((edge) => {
        const from = nodeById(edge.source);
        const to = nodeById(edge.target);
        if (!from || !to) return null;
        const isRoute = routeEdges.has(routeKey(edge.source, edge.target));
        const color = EDGE_COLORS[edge.status];
        const midpointX = (from.x + to.x) / 2;
        const midpointY = (from.y + to.y) / 2;
        return (
          <g key={edge.id}>
            <line
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              className="corridor-underlay"
            />
            <line
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              stroke={color}
              className="corridor-line"
            />
            {isRoute && (
              <line
                x1={from.x}
                y1={from.y}
                x2={to.x}
                y2={to.y}
                className="recommended-route"
              />
            )}
            <g className="edge-label" transform={`translate(${midpointX}, ${midpointY})`}>
              <rect x="-24" y="-11" width="48" height="22" rx="8" />
              <text y="4">{Math.round(edge.rho * 100)}%</text>
            </g>
          </g>
        );
      })}
      {visibleAgents.map((agent) => {
        const current = nodeById(agent.currentNode);
        const next = agent.nextNode ? nodeById(agent.nextNode) : undefined;
        if (!current) return null;
        const progress = agent.onEdge && next ? agent.edgeProgress : 0;
        const x = next ? current.x + (next.x - current.x) * progress : current.x;
        const y = next ? current.y + (next.y - current.y) * progress : current.y;
        return (
          <circle
            key={agent.id}
            cx={x}
            cy={y}
            r="5.5"
            className={agent.onEdge ? "agent-dot moving" : "agent-dot waiting"}
          />
        );
      })}
      {SIM_NODES.map((node) => {
        const isIgnition = state.ignitionSources.includes(node.id);
        return (
          <g key={node.id} className={`map-node node-${node.type}`}>
            {isIgnition && (
              <circle
                cx={node.x}
                cy={node.y}
                r="23"
                className="ignition-pulse"
              />
            )}
            <circle
              cx={node.x}
              cy={node.y}
              r={node.type === "exit" ? 14 : node.type === "junction" ? 10 : 12}
              fill={isIgnition ? "#ef625c" : NODE_COLORS[node.type]}
              className="node-marker"
            />
            {node.type === "exit" && (
              <path
                d={`M ${node.x - 5} ${node.y} l 4 4 l 7 -8`}
                className="exit-check"
              />
            )}
            <text
              x={node.x}
              y={node.y + (node.type === "exit" ? 33 : 28)}
              className="node-label"
              textAnchor="middle"
            >
              {node.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export default function Simulator() {
  const [population, setPopulation] = useState(60);
  const [speed, setSpeed] = useState(1);
  const [fireNode, setFireNode] = useState("J3");
  const [running, setRunning] = useState(false);
  const [state, setState] = useState(() => createSimulation(60));
  const stateRef = useRef(state);
  const voiceEnabledRef = useRef(true);
  const lastAnnouncedRoute = useRef<string | null>(null);
  const lastAnnouncementAt = useRef(0);
  const voiceSupported = useSyncExternalStore(
    subscribeToSpeech,
    isSpeechSupported,
    () => false,
  );

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(
    () => () => {
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    },
    [],
  );

  const announce = useCallback(
    (message: string) => {
      if (!voiceSupported || !voiceEnabledRef.current) return;
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(message);
      utterance.lang = "en-US";
      utterance.rate = 0.96;
      utterance.volume = 1;
      const englishVoice = window.speechSynthesis
        .getVoices()
        .find((voice) => voice.lang.toLowerCase().startsWith("en"));
      if (englishVoice) utterance.voice = englishVoice;
      window.speechSynthesis.speak(utterance);
    },
    [voiceSupported],
  );

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      const next = stepSimulation(stateRef.current, 0.5 * speed);
      stateRef.current = next;
      setState(next);
      if (next.agents.every((agent) => agent.evacuated)) setRunning(false);
    }, 250);
    return () => window.clearInterval(timer);
  }, [running, speed]);

  const stats = useMemo(() => statusSummary(state), [state]);
  const signboards = useMemo(() => getSignboards(state), [state]);
  const route = useMemo(
    () => findBestPath(state, SPAWN_NODE)?.path ?? [],
    [state],
  );
  const routeSignature = route.join(">");
  const percentEvacuated = state.agents.length
    ? stats.evacuated / state.agents.length
    : 0;
  const completed = stats.evacuated === state.agents.length && state.agents.length > 0;

  useEffect(() => {
    if (!running || !voiceEnabledRef.current || !voiceSupported) return;
    if (lastAnnouncedRoute.current !== routeSignature) {
      announce(
        routeAnnouncement(
          routeSignature,
          lastAnnouncedRoute.current !== null,
        ),
      );
      lastAnnouncedRoute.current = routeSignature;
      lastAnnouncementAt.current = state.time;
      return;
    }
    if (state.time - lastAnnouncementAt.current >= 25) {
      announce(
        "Please continue walking calmly along the marked evacuation route. Follow the updated signs and do not enter red, closed corridors.",
      );
      lastAnnouncementAt.current = state.time;
    }
  }, [announce, routeSignature, running, state.time, voiceSupported]);

  const reset = (nextPopulation = population) => {
    setRunning(false);
    const next = createSimulation(nextPopulation);
    stateRef.current = next;
    setState(next);
  };

  const toggleAccess = () => {
    const next = setAccessibleRouting(
      stateRef.current,
      !stateRef.current.accessibleOnly,
    );
    stateRef.current = next;
    setState(next);
  };

  const toggleVoice = () => {
    const enabled = !voiceEnabledRef.current;
    voiceEnabledRef.current = enabled;
    if (!enabled && voiceSupported) {
      window.speechSynthesis.cancel();
    }
    setVoiceEnabled(enabled);
    if (enabled) {
      if (running) {
        announce(routeAnnouncement(routeSignature, false));
        lastAnnouncedRoute.current = routeSignature;
        lastAnnouncementAt.current = state.time;
      } else {
        announce("Public announcement voice guidance is on.");
      }
    }
  };

  const [voiceEnabled, setVoiceEnabled] = useState(true);

  const toggleRunning = () => {
    if (running) {
      setRunning(false);
      return;
    }
    if (voiceEnabled) {
      announce(routeAnnouncement(routeSignature, false));
      lastAnnouncedRoute.current = routeSignature;
      lastAnnouncementAt.current = state.time;
    }
    setRunning(true);
  };

  const triggerFire = () => {
    const next = igniteAtNode(stateRef.current, fireNode);
    stateRef.current = next;
    setState(next);
    setRunning(true);
  };

  const arrowSymbol = (arrow: string) => {
    if (arrow === "GO LEFT") return "←";
    if (arrow === "GO RIGHT") return "→";
    if (arrow === "STRAIGHT") return "↑";
    return "×";
  };

  return (
    <main className="simulator-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </div>
          <div>
            <p className="brand-name">SAFEPATH</p>
            <p className="brand-subtitle">DFER EVACUATION SIMULATOR</p>
          </div>
        </div>
        <div className="topbar-center">
          <span className={`live-dot ${running ? "active" : ""}`} />
          <span>{running ? "SIMULATION LIVE" : completed ? "EVACUATION COMPLETE" : "SIMULATION PAUSED"}</span>
          <span className="topbar-divider" />
          <span className="sim-clock">{formatTime(state.time)}</span>
        </div>
        <div className="topbar-actions">
          <button
            className="button button-quiet"
            onClick={() => reset()}
            type="button"
          >
            Reset
          </button>
          <button
            className={`button ${running ? "button-stop" : "button-primary"}`}
            onClick={toggleRunning}
            disabled={completed}
            type="button"
          >
            <span>{running ? "Ⅱ" : "▶"}</span>
            {running ? "Pause" : "Run simulation"}
          </button>
        </div>
      </header>

      <section className="intro-row">
        <div>
          <p className="eyebrow">DYNAMIC NETWORK-BASED EMERGENCY RESPONSE</p>
          <h1>Evacuation guidance, in real time.</h1>
          <p className="intro-copy">
            Watch crowd flow, smoke spread, and forward-progress routing adapt as conditions change.
          </p>
        </div>
        <div className="scenario-chip">
          <span className="scenario-chip-icon">⌖</span>
          <span>
            <strong>Demo Building · Floor 1</strong>
            <small>13 nodes · 17 corridors · 3 exits</small>
          </span>
        </div>
      </section>

      <section className="kpi-grid" aria-label="Live simulation metrics">
        <KpiCard
          label="Evacuated"
          value={`${stats.evacuated} / ${state.agents.length}`}
          detail={`${Math.round(percentEvacuated * 100)}% of occupants`}
          accent="#43d49b"
        />
        <KpiCard
          label="Still inside"
          value={String(stats.active)}
          detail="occupants in the building"
          accent="#6daaff"
        />
        <KpiCard
          label="Peak corridor load"
          value={formatPercent(stats.maxDensity)}
          detail="of rated corridor capacity"
          accent={stats.maxDensity >= 0.7 ? "#f4b740" : "#b09aff"}
        />
        <KpiCard
          label="Mean waiting time"
          value={`${stats.averageWait.toFixed(1)}s`}
          detail={`${stats.red} blocked · ${stats.yellow} congested`}
          accent={stats.red ? "#ef7370" : "#f4b740"}
        />
      </section>

      <section className="workspace-grid">
        <div className="main-column">
          <article className="panel map-panel">
            <div className="panel-heading map-heading">
              <div>
                <p className="panel-kicker">LIVE FLOOR PLAN</p>
                <h2>Evacuation network</h2>
              </div>
              <div className="map-heading-meta">
                <span className="floor-pill">FLOOR 1</span>
                <span className="map-scale">1 unit = 0.1 m</span>
              </div>
            </div>
            <div className="map-wrap">
              <EvacuationMap state={state} route={route} />
            </div>
            <div className="map-footer">
              <div className="map-legend">
                <span><i className="legend-line green" />Clear</span>
                <span><i className="legend-line yellow" />Congested</span>
                <span><i className="legend-line red" />Hazard / closed</span>
                <span><i className="legend-person" />Evacuees</span>
              </div>
              <span className="route-caption">
                {route.length
                  ? `Recommended from Start Hall: ${route.join("  →  ")}`
                  : "No safe route currently available"}
              </span>
            </div>
          </article>

          <div className="lower-grid">
            <article className="panel chart-panel">
              <div className="panel-heading compact-heading">
                <div>
                  <p className="panel-kicker">PROGRESS</p>
                  <h2>Evacuation curve</h2>
                </div>
                <span className="chart-total">{stats.evacuated} evacuated</span>
              </div>
              <EvacuationChart state={state} />
            </article>
            <article className="panel exit-panel">
              <div className="panel-heading compact-heading">
                <div>
                  <p className="panel-kicker">DESTINATIONS</p>
                  <h2>Exit status</h2>
                </div>
              </div>
              <div className="exit-list">
                {SIM_NODES.filter((node) => node.type === "exit").map((exit) => {
                  const incoming = state.edges.filter(
                    (edge) => edge.source === exit.id || edge.target === exit.id,
                  );
                  const closed = incoming.every((edge) => edge.status === "RED");
                  const load = incoming.reduce(
                    (total, edge) => total + edge.occupancy + edge.queued,
                    0,
                  );
                  return (
                    <div className="exit-row" key={exit.id}>
                      <span className={`exit-status-dot ${closed ? "closed" : ""}`} />
                      <span className="exit-name">{exit.label}</span>
                      <span className="exit-load">{closed ? "Blocked" : `${load} nearby`}</span>
                    </div>
                  );
                })}
              </div>
            </article>
          </div>
        </div>

        <aside className="side-column">
          <article className="panel controls-panel">
            <div className="panel-heading">
              <div>
                <p className="panel-kicker">SCENARIO SETUP</p>
                <h2>Incident controls</h2>
              </div>
              <span className="control-icon">◈</span>
            </div>
            <label className="field-label" htmlFor="population">
              Evacuee population <strong>{population}</strong>
            </label>
            <input
              id="population"
              type="range"
              min="10"
              max="120"
              step="5"
              value={population}
              onChange={(event) => {
                const next = Number(event.target.value);
                setPopulation(next);
                reset(next);
              }}
            />
            <div className="range-labels"><span>10</span><span>120 people</span></div>

            <div className="control-divider" />
            <div className="switch-row">
              <span>
                <strong>Accessible routes only</strong>
                <small>Exclude stairs and non-accessible paths</small>
              </span>
              <button
                className={`switch ${state.accessibleOnly ? "on" : ""}`}
                type="button"
                role="switch"
                aria-checked={state.accessibleOnly}
                aria-label="Accessible routes only"
                onClick={toggleAccess}
              >
                <span />
              </button>
            </div>
            <div className="control-divider" />
            <div className="switch-row">
              <span>
                <strong>Public announcement voice</strong>
                <small>
                  {!voiceSupported
                    ? "Speech is not supported by this browser"
                    : voiceEnabled
                      ? "Route updates and walking reminders"
                      : "Voice guidance is muted"}
                </small>
              </span>
              <button
                className={`switch ${voiceEnabled && voiceSupported ? "on" : ""}`}
                type="button"
                role="switch"
                aria-checked={voiceEnabled && voiceSupported}
                aria-label="Public announcement voice"
                disabled={!voiceSupported}
                onClick={toggleVoice}
              >
                <span />
              </button>
            </div>
            <button
              className="button button-test-voice"
              type="button"
              disabled={!voiceSupported || !voiceEnabled}
              onClick={() =>
                announce(
                  "Public announcement system test. Please stay calm and follow the marked evacuation route to the nearest safe exit.",
                )
              }
            >
              Test voice announcement
            </button>
            <div className="control-divider" />
            <label className="field-label" htmlFor="fire-location">
              Smoke / fire location
            </label>
            <div className="fire-controls">
              <select
                id="fire-location"
                value={fireNode}
                onChange={(event) => setFireNode(event.target.value)}
              >
                {SIM_NODES.filter((node) => node.type !== "exit").map((node) => (
                  <option value={node.id} key={node.id}>{node.label}</option>
                ))}
              </select>
              <button
                className="button button-fire"
                type="button"
                onClick={triggerFire}
                disabled={state.ignitionSources.includes(fireNode)}
              >
                Ignite
              </button>
            </div>
            <p className="control-hint">
              Smoke propagates through the floor plan. Confirmed corridors close automatically.
            </p>
            <div className="control-divider" />
            <label className="field-label" htmlFor="simulation-speed">
              Simulation speed
              <strong>{speed}×</strong>
            </label>
            <div className="speed-options" id="simulation-speed">
              {[1, 2, 4].map((value) => (
                <button
                  key={value}
                  type="button"
                  className={speed === value ? "speed-option selected" : "speed-option"}
                  onClick={() => setSpeed(value)}
                >
                  {value}×
                </button>
              ))}
            </div>
          </article>

          <article className="panel guidance-panel">
            <div className="panel-heading">
              <div>
                <p className="panel-kicker">ADAPTIVE WAYFINDING</p>
                <h2>Virtual signboards</h2>
              </div>
              <span className="guidance-live"><i />LIVE</span>
            </div>
            <p className="panel-description">
              Junction directions update as congestion and hazards change.
            </p>
            <div className="sign-list">
              {signboards.slice(0, 5).map((sign) => (
                <div className="sign-row" key={sign.junction}>
                  <span className={`sign-arrow ${sign.arrow === "DO NOT ENTER" ? "blocked" : ""}`}>
                    {arrowSymbol(sign.arrow)}
                  </span>
                  <span className="sign-place">
                    <strong>{SIM_NODES.find((node) => node.id === sign.junction)?.label}</strong>
                    <small>{sign.blocked.length ? `${sign.blocked.length} corridor blocked` : "Route clear"}</small>
                  </span>
                  <span className="sign-direction">{sign.arrow}</span>
                </div>
              ))}
            </div>
          </article>

          <article className="panel event-panel">
            <div className="panel-heading compact-heading">
              <div>
                <p className="panel-kicker">SYSTEM ACTIVITY</p>
                <h2>Incident log</h2>
              </div>
              <span className="event-count">{state.events.length} events</span>
            </div>
            <div className="event-list">
              {state.events.slice(0, 5).map((event) => (
                <div className="event-row" key={event.id}>
                  <span className={`event-marker ${event.kind}`} />
                  <span className="event-message">{event.message}</span>
                  <time>{formatTime(event.time)}</time>
                </div>
              ))}
              {state.events.length === 0 && (
                <p className="empty-events">Start the simulation to see live updates.</p>
              )}
            </div>
          </article>
        </aside>
      </section>

      <footer className="disclaimer">
        <span className="disclaimer-mark">i</span>
        <p>
          Research/demo simulation only. This model is not validated for real emergency response or life-safety decisions.
        </p>
        <span className="footer-tag">DFER · DEMO SCENARIO</span>
      </footer>
    </main>
  );
}
