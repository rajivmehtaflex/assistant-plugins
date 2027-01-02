(() => {
  const params = new URLSearchParams(window.location.search);
  let runId = params.get("run") || "";
  const folder = params.get("folder") || "";
  const script = params.get("script") || "";
  const preMintedWs = params.get("ws") || "";
  const agentMonitor = runId === "agent-latest";

  const runMetaEl = document.getElementById("run-meta");
  const msSummaryEl = document.getElementById("ms-summary");
  const recPillEl = document.getElementById("rec-pill");
  const recLabelEl = document.getElementById("rec-label");
  const svgEl = document.getElementById("seq-svg");
  const diagramScrollEl = document.getElementById("diagram-scroll");
  const tickerEl = document.getElementById("ticker-text");
  const replayBarEl = document.getElementById("replay-bar");
  const replayBtnEl = document.getElementById("replay-btn");
  const replayPauseEl = document.getElementById("replay-pause");
  const replayStepEl = document.getElementById("replay-step");
  const replaySpeedEl = document.getElementById("replay-speed");
  const replayControlsEl = document.getElementById("replay-controls");

  const events = [];
  const lanes = [];
  let lastT = 0;
  let authToken = "";
  let connectedWs = false;
  let runDone = false; // run finished AND fully rendered
  let streamDone = false; // the WebSocket delivered its `done`
  let vizPaused = false; // pause applies to the visualization, never to the script
  let renderedCount = 0; // raw events drawn so far during live pacing
  let focusRawIdx = -1; // arrow highlighted as "current"

  // Replay state: slow-motion re-render of stored event prefixes.
  // { queue: [{event, rawIdx}], pos, playing, timer, startRaw }
  const REPLAY_BASE_MS = 350;
  const CATCHUP_THRESHOLD = 10;
  let replay = null;
  let liveDrainTimer = undefined;

  function esc(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function authHeaders() {
    return authToken ? { Authorization: `Bearer ${authToken}` } : {};
  }

  function ensureLane(name) {
    if (!name) return;
    if (!lanes.includes(name)) lanes.push(name);
  }

  function setStatusError(message) {
    if (runMetaEl) runMetaEl.textContent = message;
    if (tickerEl) tickerEl.textContent = message;
    if (recPillEl && recLabelEl) {
      recPillEl.className = "rec-pill rec-done";
      recLabelEl.textContent = "ERR";
    }
  }

  function setPill(mode, label) {
    if (!recPillEl || !recLabelEl) return;
    recPillEl.className = `rec-pill rec-${mode}`;
    recLabelEl.textContent = label;
  }

  function updateHeader(done) {
    if (runMetaEl) {
      runMetaEl.textContent = script ? `${script} • run ${runId}` : `run ${runId || "live"}`;
    }
    if (msSummaryEl) {
      msSummaryEl.textContent = `${events.length} events • ${lastT.toFixed(1)} ms`;
    }
    if (done) setPill("done", "DONE");
  }

  function refreshReplayBar() {
    const show = runDone || events.length > 0 || replay !== null;
    if (replayBarEl) replayBarEl.hidden = !show;
    const inReplay = replay !== null;
    const inLive = !runDone && events.length > 0;
    if (replayBtnEl) replayBtnEl.hidden = inReplay || !runDone;
    if (replayControlsEl) replayControlsEl.hidden = !(inReplay || inLive);
    const playing = inReplay ? replay.playing : !vizPaused;
    if (replayPauseEl) replayPauseEl.textContent = playing ? "⏸" : "▶";
  }

  /** Keeps the newest arrow visible, panning the scroll container on both axes. */
  function revealCurrentArrow() {
    if (!svgEl) return;
    const current = svgEl.querySelector(".svg-arrow.current");
    const target = current ?? svgEl.lastElementChild;
    target?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }

  function renderDiagram(upto, from) {
    if (!svgEl) return;
    const limit = upto === undefined ? events.length : upto;
    const start = from === undefined ? 0 : from;
    const visible = events
      .slice(start, limit)
      .filter((e) => e.kind !== "run_start" && e.kind !== "run_end");
    const laneGap = 210;
    const padX = 110;
    const topY = 56;
    const rowH = 44;
    const width = Math.max(640, padX * 2 + Math.max(0, lanes.length - 1) * laneGap);
    const height = Math.max(240, topY + visible.length * rowH + 40);

    svgEl.setAttribute("width", String(width));
    svgEl.setAttribute("height", String(height));
    svgEl.setAttribute("viewBox", `0 0 ${width} ${height}`);

    const parts = [
      `<defs>
        <marker id="arr-call" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#4edea3" />
        </marker>
        <marker id="arr-ret" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#54d8e7" />
        </marker>
        <marker id="arr-exc" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#ff6b6b" />
        </marker>
      </defs>`,
    ];

    lanes.forEach((name, idx) => {
      const x = padX + idx * laneGap;
      parts.push(
        `<rect x="${x - 82}" y="10" width="164" height="28" rx="6" fill="#1f252c" stroke="#36414d" />`,
        `<text x="${x}" y="29" text-anchor="middle" fill="#dee3ea" font-family="ui-monospace,monospace" font-size="11">${esc(name.length > 20 ? name.slice(-20) : name)}</text>`,
        `<line x1="${x}" y1="38" x2="${x}" y2="${height - 16}" stroke="#2c353f" stroke-dasharray="4 4" />`,
      );
    });

    visible.forEach((ev, visIdx) => {
      const rawIdx = events.indexOf(ev);
      const fromX = padX + Math.max(0, lanes.indexOf(ev.fromLane)) * laneGap;
      const toX = padX + Math.max(0, lanes.indexOf(ev.toLane)) * laneGap;
      const y = topY + visIdx * rowH + 18;
      const isSelf = fromX === toX;

      const color = ev.kind === "exception" ? "#ff6b6b" : ev.kind === "return" || ev.kind === "span_end" ? "#54d8e7" : "#4edea3";
      const dash = ev.kind === "return" || ev.kind === "span_end" ? 'stroke-dasharray="5 3"' : "";
      const marker = ev.kind === "exception" ? "url(#arr-exc)" : ev.kind === "return" || ev.kind === "span_end" ? "url(#arr-ret)" : "url(#arr-call)";

      let labelText = ev.label;
      if (ev.kind === "call" && ev.args && Object.keys(ev.args).length > 0) {
        const argPreview = Object.entries(ev.args)
          .slice(0, 2)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ");
        labelText = `${ev.label}(${argPreview})`;
      } else if (ev.kind === "return") {
        labelText = `${ev.label} → ${ev.returned ?? ""}${ev.durationMs !== undefined ? ` (${ev.durationMs}ms)` : ""}`;
      } else if (ev.kind === "exception") {
        labelText = `✗ ${ev.exc || ev.label}`;
      } else if (ev.kind === "span_end") {
        // Model responses: label is the model name; append duration and token counts when known.
        let extra = ev.durationMs !== undefined ? `${Math.round(ev.durationMs)}ms` : "";
        const totalTokens = ev.attrs && typeof ev.attrs.totalTokens === "number" ? ev.attrs.totalTokens : undefined;
        if (totalTokens !== undefined) {
          extra = extra === "" ? `${totalTokens} tok` : `${extra} • ${totalTokens} tok`;
        }
        labelText = extra === "" ? ev.label : `${ev.label} (${extra})`;
      }
      if (labelText.length > 46) labelText = `${labelText.slice(0, 45)}…`;

      const isNew = rawIdx === focusRawIdx;
      const len = isSelf ? 100 : Math.max(1, Math.abs(toX - fromX));
      const groupClass = `svg-arrow${isNew ? " current new" : ""}`;
      const groupStyle = isNew ? ` style="--len: ${len}px"` : "";

      if (isSelf) {
        parts.push(
          `<g class="${groupClass}"${groupStyle} data-idx="${rawIdx}">`,
          `<path d="M ${fromX} ${y - 8} h 42 v 16 h -42" fill="none" stroke="${color}" stroke-width="1.6" ${dash} marker-end="${marker}" />`,
          `<text x="${fromX + 48}" y="${y + 4}" fill="${color}" font-family="ui-monospace,monospace" font-size="10.5">${esc(labelText)}</text>`,
          `</g>`,
        );
      } else {
        const midX = (fromX + toX) / 2;
        parts.push(
          `<g class="${groupClass}"${groupStyle} data-idx="${rawIdx}">`,
          `<line x1="${fromX}" y1="${y}" x2="${toX}" y2="${y}" stroke="${color}" stroke-width="1.6" ${dash} marker-end="${marker}" />`,
          `<text x="${midX}" y="${y - 6}" text-anchor="middle" fill="${color}" font-family="ui-monospace,monospace" font-size="10.5">${esc(labelText)}</text>`,
          `</g>`,
        );
      }
    });

    svgEl.innerHTML = parts.join("");
    // Replay-from-selected-event: with the run done, clicking any arrow replays from it.
    svgEl.querySelectorAll(".svg-arrow").forEach((node) => {
      node.addEventListener("click", () => {
        if (runDone) startReplayFrom(Number(node.getAttribute("data-idx")));
      });
    });
  }

  function describeEvent(ev) {
    return `[${ev.kind}] ${ev.fromLane} → ${ev.toLane} · ${ev.label}${ev.exc ? ` (${ev.exc})` : ""}`;
  }

  function replayQueue() {
    return events
      .map((event, rawIdx) => ({ event, rawIdx }))
      .filter((x) => x.event.kind !== "run_start" && x.event.kind !== "run_end");
  }

  function replayCadence() {
    const speed = replaySpeedEl ? Number(replaySpeedEl.value) || 1 : 1;
    return REPLAY_BASE_MS / speed;
  }

  function stopLiveDrainTimer() {
    if (liveDrainTimer !== undefined) {
      clearTimeout(liveDrainTimer);
      liveDrainTimer = undefined;
    }
  }

  function scheduleLiveDrain() {
    if (liveDrainTimer !== undefined || replay !== null || vizPaused) return;
    liveDrainTimer = setTimeout(liveDrainStep, replayCadence());
  }

  function liveDrainOnce(max = 1) {
    let lastRaw = -1;
    for (let drained = 0; drained < max && renderedCount < events.length; drained += 1) {
      renderedCount += 1;
      lastRaw = renderedCount - 1;
    }
    if (lastRaw >= 0) {
      focusRawIdx = lastRaw;
      renderDiagram(renderedCount, 0);
      revealCurrentArrow();
      const ev = events[lastRaw];
      if (tickerEl) tickerEl.textContent = describeEvent(ev);
      if (msSummaryEl) {
        msSummaryEl.textContent = `${renderedCount} / ${events.length} events • ${Number(ev.t || 0).toFixed(1)} ms`;
      }
    }
  }

  function liveDrainStep() {
    liveDrainTimer = undefined;
    if (replay !== null || vizPaused) return;
    const backlog = events.length - renderedCount;
    // Adaptive catch-up: a fast script must not leave the view hopelessly behind.
    const burst = backlog > CATCHUP_THRESHOLD ? Math.min(backlog, 1 + Math.floor(backlog / CATCHUP_THRESHOLD)) : 1;
    liveDrainOnce(burst);
    if (renderedCount < events.length || !streamDone) {
      liveDrainTimer = setTimeout(liveDrainStep, replayCadence());
    } else {
      onLiveFullyRendered();
    }
  }

  function onLiveFullyRendered() {
    runDone = true;
    focusRawIdx = -1;
    renderDiagram();
    updateHeader(true);
    refreshReplayBar();
    if (tickerEl) tickerEl.textContent = `Run complete (${events.length} events in ${lastT.toFixed(1)} ms)`;
  }

  function stopReplayTimer() {
    if (replay?.timer !== undefined) clearTimeout(replay.timer);
  }

  function startReplayFrom(rawIdx) {
    if (!runDone || events.length === 0) return;
    const queue = replayQueue().filter((x) => x.rawIdx >= rawIdx);
    if (queue.length === 0) return;
    stopReplayTimer();
    replay = { queue, pos: 0, playing: true, timer: undefined, currentRawIdx: -1, startRaw: rawIdx };
    setPill("replay", "REPLAY");
    refreshReplayBar();
    replayStep();
  }

  function replayStep() {
    if (replay === null) return;
    if (replay.pos >= replay.queue.length) {
      finishReplay();
      return;
    }
    const { event, rawIdx } = replay.queue[replay.pos];
    focusRawIdx = rawIdx;
    replay.pos += 1;
    renderDiagram(rawIdx + 1, replay.startRaw);
    revealCurrentArrow();
    if (tickerEl) tickerEl.textContent = `[replay] ${describeEvent(event)}`;
    if (msSummaryEl) {
      msSummaryEl.textContent = `${replay.pos} / ${replay.queue.length} events • ${Number(event.t || 0).toFixed(1)} ms`;
    }
    if (replay.playing) {
      replay.timer = setTimeout(replayStep, replayCadence());
    }
  }

  function finishReplay() {
    stopReplayTimer();
    replay = null;
    focusRawIdx = -1;
    renderDiagram();
    // Overview after the show: back to the top-left of the diagram.
    diagramScrollEl?.scrollTo({ top: 0, left: 0, behavior: "smooth" });
    updateHeader(true);
    if (tickerEl) tickerEl.textContent = `Replay complete (${events.length} events)`;
    refreshReplayBar();
  }

  function toggleReplayPause() {
    if (replay !== null) {
      if (replay.playing) {
        replay.playing = false;
        stopReplayTimer();
      } else {
        replay.playing = true;
        replayStep();
      }
    } else {
      // Live pacing pause: freezes the drawing, never the script itself.
      vizPaused = !vizPaused;
      if (vizPaused) {
        stopLiveDrainTimer();
        setPill("replay", "PAUSED");
        if (tickerEl) tickerEl.textContent = "View paused — the script keeps running.";
      } else {
        setPill("live", "REC");
        scheduleLiveDrain();
      }
    }
    refreshReplayBar();
  }

  function replayStepOnce() {
    if (replay !== null) {
      if (replay.playing) toggleReplayPause();
      replayStep();
      return;
    }
    // Live pacing: freeze the drain, then draw exactly one event.
    vizPaused = true;
    stopLiveDrainTimer();
    liveDrainOnce(1);
    setPill("replay", "PAUSED");
    refreshReplayBar();
  }

  function ingestEvents(batch) {
    if (replay !== null) return; // a replay is a closed re-render of a finished run
    for (const ev of batch) {
      events.push(ev);
      ensureLane(ev.fromLane);
      ensureLane(ev.toLane);
      if (typeof ev.t === "number" && ev.t > lastT) lastT = ev.t;
    }
    refreshReplayBar();
    scheduleLiveDrain();
  }

  /** Agent monitor: the stream moved to a newer turn — clear the view and start over. */
  function resetForRun(nextRunId) {
    stopReplayTimer();
    stopLiveDrainTimer();
    replay = null;
    vizPaused = false;
    events.length = 0;
    lanes.length = 0;
    lastT = 0;
    renderedCount = 0;
    focusRawIdx = -1;
    runDone = false;
    streamDone = false;
    if (nextRunId) runId = nextRunId;
    setPill("live", "REC");
    updateHeader(false);
    refreshReplayBar();
    if (replayBarEl) replayBarEl.hidden = true;
    renderDiagram(0, 0);
    if (tickerEl) tickerEl.textContent = "Following the newest @Pi turn…";
  }

  function openSocket(rawUrl) {
    if (connectedWs) return;
    connectedWs = true;
    const baseWs = rawUrl.startsWith("http")
      ? rawUrl.replace(/^http/, "ws")
      : `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${rawUrl}`;
    const sep = baseWs.includes("?") ? "&" : "?";
    const wsUrl = `${baseWs}${sep}run=${encodeURIComponent(runId)}&folder=${encodeURIComponent(folder)}`;

    const ws = new WebSocket(wsUrl);
    ws.addEventListener("message", (msg) => {
      try {
        const data = JSON.parse(msg.data);
        if (data.type === "events" && Array.isArray(data.events)) {
          ingestEvents(data.events);
        } else if (data.type === "reset" && typeof data.runId === "string") {
          resetForRun(data.runId);
        } else if (data.type === "done") {
          streamDone = true;
          refreshReplayBar();
          scheduleLiveDrain();
        } else if (data.type === "error") {
          setStatusError(data.message || "Stream error");
        }
      } catch {
        // Ignore malformed WS messages
      }
    });
    ws.addEventListener("error", () => {
      setStatusError("WebSocket connection failed.");
    });
    ws.addEventListener("close", () => {
      if (events.length > 0) {
        streamDone = true;
        refreshReplayBar();
        scheduleLiveDrain();
      }
    });
  }

  async function connectWithTokenFetch() {
    if (connectedWs) return;
    try {
      const res = await fetch("/x/codespace.flow-visualizer/token", { headers: authHeaders() });
      if (!res.ok) {
        setStatusError(`Sign in required (${res.status}) — open via the Flow Visualizer card in chat.`);
        return;
      }
      const { url } = await res.json();
      if (typeof url === "string" && url !== "") {
        openSocket(url);
      } else {
        setStatusError("Could not obtain stream token.");
      }
    } catch {
      setStatusError("Could not connect to flow stream.");
    }
  }

  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.type !== "flow-auth") return;
    if (typeof data.pageToken === "string" && data.pageToken !== "") {
      authToken = data.pageToken;
    }
    if (typeof data.wsUrl === "string" && data.wsUrl !== "") {
      openSocket(data.wsUrl);
    } else if (!connectedWs) {
      void connectWithTokenFetch();
    }
  });

  updateHeader(false);
  if (replayBarEl) replayBarEl.hidden = true;
  if (agentMonitor && tickerEl) tickerEl.textContent = "Waiting for the next @Pi turn — send any prompt in the chat.";
  if (replayBtnEl) replayBtnEl.addEventListener("click", () => startReplayFrom(0));
  if (replayPauseEl) replayPauseEl.addEventListener("click", toggleReplayPause);
  if (replayStepEl) replayStepEl.addEventListener("click", replayStepOnce);
  if (preMintedWs) {
    openSocket(preMintedWs);
  } else if (window.parent && window.parent !== window) {
    window.parent.postMessage({ type: "flow-ready" }, window.location.origin);
    setTimeout(() => {
      if (!connectedWs) void connectWithTokenFetch();
    }, 1500);
  } else {
    void connectWithTokenFetch();
  }
})();
