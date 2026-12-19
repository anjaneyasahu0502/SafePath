# SafePath DFER

SafePath is a research/demo simulator for **Dynamic Forward-Progress Evacuation Routing (DFER)** and congestion management. It models a demo building as a network of corridors, junctions, and exits, then visualizes evacuees and changing route guidance as conditions evolve.

## Run the web simulator

Requirements: Node.js and npm.

```powershell
npm install
npm run dev
```

Open the local URL printed by Next.js (usually `http://localhost:3000`). The web simulator runs in the browser and does not require PostgreSQL or a `DATABASE_URL`.

## Try a scenario

- **Run simulation** to start crowd movement; use **Pause** or **Reset** to control it.
- Change the population or simulation speed in **Incident controls**.
- Toggle **Accessible routes only** to avoid non-accessible corridors.
- Choose a location and select **Ignite** to introduce smoke. Confirmed hazardous corridors close, and route guidance adapts.
- **Public announcement voice** uses the browser's built-in speech synthesis for initial directions, route changes, and periodic walking reminders. Use **Test voice announcement** to check audio.

The floor plan is defined in `config/building_layout.json`. The browser simulation and routing logic live in `src/simulator/engine.ts`; its dashboard is in `src/app/simulator.tsx`. Python routing, hazard, and agent modules are also in `python_sim/`.

## Safety notice

This is a demo/research model. It has not been validated for real buildings, emergency operations, or life-safety decisions. Do not use its routes as real emergency instructions.