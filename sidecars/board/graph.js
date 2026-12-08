(() => {
  const ACTIVE_STATUSES = new Set(["running", "starting"]);
  const NODE_W = 184;
  const NODE_H = 62;
  const H_GAP = 18;
  const V_GAP = 48;
  const PAD_X = 18;
  const PAD_Y = 18;
  const ROOT_ROW_MAX_W = 920;

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[c]);
  }

  function truncate(s, maxLen) {
    const str = String(s || "").trim();
    if (str.length <= maxLen) return str;
    return `${str.slice(0, Math.max(1, maxLen - 1))}…`;
  }

  function fmtDuration(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    if (totalSec < 60) return `${totalSec}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins < 60) return `${mins}m ${String(secs).padStart(2, "0")}s`;
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ${String(mins % 60).padStart(2, "0")}m`;
  }

  function runElapsedMs(run) {
    if (!run) return 0;
    if (ACTIVE_STATUSES.has(run.status) && run.startedAt) {
      return Math.max(0, Date.now() - run.startedAt);
    }
    if (Number.isFinite(run.durationMs) && run.durationMs > 0) return run.durationMs;
    if (run.finishedAt && run.startedAt) return Math.max(0, run.finishedAt - run.startedAt);
    return 0;
  }

  function selectRoots(treeRoots, selectedRootId) {
    if (!Array.isArray(treeRoots) || treeRoots.length === 0) return [];
    if (!selectedRootId || selectedRootId === "all") return treeRoots;
    const match = treeRoots.filter((n) => n.runId === selectedRootId);
    return match.length > 0 ? match : treeRoots;
  }

  function flattenTree(roots) {
    const out = [];
    const seen = new Set();
    function walk(node) {
      if (!node || !node.run || seen.has(node.runId)) return;
      seen.add(node.runId);
      out.push(node);
      for (const child of node.children || []) {
        walk(child);
      }
    }
    for (const root of roots) walk(root);
    return out;
  }

  function buildTimelineSteps(roots) {
    const nodes = flattenTree(roots);
    const steps = [];
    for (const node of nodes) {
      const r = node.run;
      const startTs = Number.isFinite(r.startedAt) ? r.startedAt : 0;
      steps.push({
        ts: startTs,
        order: 0,
        runId: r.runId,
        parentRunId: r.parentRunId || null,
        kind: "start",
        run: r,
      });
      if (!ACTIVE_STATUSES.has(r.status)) {
        const endTs = Number.isFinite(r.finishedAt)
          ? r.finishedAt
          : startTs + (Number.isFinite(r.durationMs) ? r.durationMs : 1);
        steps.push({
          ts: Math.max(startTs, endTs),
          order: 1,
          runId: r.runId,
          parentRunId: r.parentRunId || null,
          kind: "finish",
          run: r,
        });
      }
    }
    steps.sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      if (a.order !== b.order) return a.order - b.order;
      return String(a.runId).localeCompare(String(b.runId));
    });
    return steps;
  }

  function computeSubtreeSpan(node, spanMap) {
    const children = node.children || [];
    if (children.length === 0) {
      spanMap.set(node.runId, NODE_W);
      return NODE_W;
    }
    let sum = 0;
    for (let i = 0; i < children.length; i += 1) {
      sum += computeSubtreeSpan(children[i], spanMap);
      if (i > 0) sum += H_GAP;
    }
    const span = Math.max(NODE_W, sum);
    spanMap.set(node.runId, span);
    return span;
  }

  function computeTreeDepth(node) {
    const children = node.children || [];
    if (children.length === 0) return 0;
    let maxD = 0;
    for (const c of children) {
      maxD = Math.max(maxD, 1 + computeTreeDepth(c));
    }
    return maxD;
  }

  function layoutTreeGraph(roots) {
    const spanMap = new Map();
    const placedNodes = [];
    const edges = [];

    let cursorX = PAD_X;
    let cursorY = PAD_Y;
    let rowMaxH = 0;
    let maxW = 360;
    let maxH = 180;

    function placeNode(node, leftX, topY, depth) {
      const span = spanMap.get(node.runId) || NODE_W;
      const x = Math.round(leftX + (span - NODE_W) / 2);
      const y = Math.round(topY + depth * (NODE_H + V_GAP));

      placedNodes.push({
        runId: node.runId,
        run: node.run,
        x,
        y,
        w: NODE_W,
        h: NODE_H,
        depth,
        contextOnly: Boolean(node._filterContextOnly),
      });

      const children = node.children || [];
      if (children.length > 0) {
        let childrenTotal = 0;
        for (let i = 0; i < children.length; i += 1) {
          childrenTotal += spanMap.get(children[i].runId) || NODE_W;
          if (i > 0) childrenTotal += H_GAP;
        }
        let childLeft = leftX + Math.max(0, (span - childrenTotal) / 2);
        for (const child of children) {
          const childSpan = spanMap.get(child.runId) || NODE_W;
          const childX = Math.round(childLeft + (childSpan - NODE_W) / 2);
          const childY = Math.round(topY + (depth + 1) * (NODE_H + V_GAP));
          edges.push({
            fromId: node.runId,
            toId: child.runId,
            x1: Math.round(x + NODE_W / 2),
            y1: Math.round(y + NODE_H),
            x2: Math.round(childX + NODE_W / 2),
            y2: childY,
            caller: child.run.caller || node.run.agent || "",
          });
          placeNode(child, childLeft, topY, depth + 1);
          childLeft += childSpan + H_GAP;
        }
      }
    }

    for (let i = 0; i < roots.length; i += 1) {
      const root = roots[i];
      const span = computeSubtreeSpan(root, spanMap);
      const depthLevels = 1 + computeTreeDepth(root);
      const treeH = depthLevels * NODE_H + Math.max(0, depthLevels - 1) * V_GAP;

      if (i > 0 && cursorX + span + PAD_X > ROOT_ROW_MAX_W) {
        cursorX = PAD_X;
        cursorY += rowMaxH + V_GAP;
        rowMaxH = 0;
      }

      placeNode(root, cursorX, cursorY, 0);
      maxW = Math.max(maxW, cursorX + span + PAD_X);
      rowMaxH = Math.max(rowMaxH, treeH);
      maxH = Math.max(maxH, cursorY + rowMaxH + PAD_Y);
      cursorX += span + H_GAP * 2;
    }

    return {
      nodes: placedNodes,
      edges,
      width: Math.max(320, Math.round(maxW)),
      height: Math.max(180, Math.round(maxH)),
    };
  }

  function renderSvgGraph({
    svgEl,
    treeRoots,
    selectedRootId = "all",
    replayIdx = null,
    zoom = 1,
    fitWidth = 0,
    onSelectRun,
  }) {
    if (!svgEl) return { steps: [], width: 320, height: 180, activeStep: null, clampedIdx: null };

    const targetRoots = selectRoots(treeRoots, selectedRootId);
    const steps = buildTimelineSteps(targetRoots);

    if (targetRoots.length === 0) {
      svgEl.innerHTML = "";
      svgEl.setAttribute("viewBox", "0 0 320 120");
      svgEl.style.width = "100%";
      return { steps, width: 320, height: 120, activeStep: null, clampedIdx: null };
    }

    const layout = layoutTreeGraph(targetRoots);
    const hasExplicitIdx =
      replayIdx !== null &&
      replayIdx !== undefined &&
      Number.isFinite(Number(replayIdx));
    const isLive = !hasExplicitIdx || steps.length === 0;
    const clampedIdx = isLive
      ? null
      : Math.max(0, Math.min(Math.trunc(Number(replayIdx)), steps.length - 1));
    const activeStep = clampedIdx !== null ? steps[clampedIdx] : null;

    const visibleIds = new Set();
    const finishedIds = new Set();
    if (isLive) {
      for (const n of layout.nodes) {
        visibleIds.add(n.runId);
        if (!ACTIVE_STATUSES.has(n.run.status)) finishedIds.add(n.runId);
      }
    } else {
      for (let i = 0; i <= clampedIdx; i += 1) {
        const st = steps[i];
        if (st.kind === "start") visibleIds.add(st.runId);
        if (st.kind === "finish") finishedIds.add(st.runId);
      }
    }

    const defs = `
      <defs>
        <marker id="es-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path class="arrowhead" d="M 0 1.5 L 9 5 L 0 8.5 z" />
        </marker>
      </defs>
    `;

    const edgeParts = [];
    for (const edge of layout.edges) {
      const bothVisible = visibleIds.has(edge.fromId) && visibleIds.has(edge.toId);
      if (!bothVisible) continue;
      const midY = Math.round((edge.y1 + edge.y2) / 2);
      const isCur = Boolean(
        activeStep &&
        activeStep.kind === "start" &&
        activeStep.runId === edge.toId &&
        activeStep.parentRunId === edge.fromId,
      );
      const isPast = !isLive && !isCur && finishedIds.has(edge.toId);
      const cls = `edge${isCur ? " cur" : ""}${isPast ? " past" : ""}`;
      const d = `M ${edge.x1} ${edge.y1} C ${edge.x1} ${midY}, ${edge.x2} ${midY}, ${edge.x2} ${edge.y2 - 3}`;
      edgeParts.push(`<path class="${cls}" d="${d}" marker-end="url(#es-arrow)" />`);
      if (edge.caller) {
        const lx = Math.round((edge.x1 + edge.x2) / 2);
        const ly = midY - 2;
        const callerText = window.SwarmIcons?.normalizeCallerLabel
          ? window.SwarmIcons.normalizeCallerLabel(edge.caller)
          : edge.caller;
        edgeParts.push(`<text class="count" x="${lx}" y="${ly}" text-anchor="middle">${esc(truncate(callerText, 24))}</text>`);
      }
    }

    const nodeParts = [];
    for (const n of layout.nodes) {
      const r = n.run;
      const isVisible = visibleIds.has(n.runId);
      const replayStatus = isLive
        ? r.status
        : finishedIds.has(n.runId)
          ? r.status
          : "running";
      const isActive = ACTIVE_STATUSES.has(replayStatus);
      const isKilled = replayStatus === "timeout" || replayStatus === "killed" || replayStatus === "interrupted";
      const isFailed = replayStatus === "failed";
      const isHot = Boolean(activeStep && activeStep.runId === n.runId);

      const classes = ["node", "graph-node"];
      if (!isVisible) classes.push("inactive");
      if (n.contextOnly) classes.push("filter-context");
      if (isHot) classes.push("hot");
      if (isKilled) classes.push("killed");
      if (isFailed) classes.push("failed");

      const meta = window.SwarmIcons?.getAgentMeta
        ? window.SwarmIcons.getAgentMeta(r.agent)
        : { id: String(r.agent || "cli").toLowerCase(), shortLabel: String(r.agent || "CLI").toUpperCase(), isKnown: false };
      const agentId = meta.id;
      const agentCls = meta.isKnown ? agentId : "origin";
      const shortLabel = truncate(meta.shortLabel || agentId.toUpperCase(), 10);
      const iconSvg = window.SwarmIcons?.createGraphIconSvg
        ? window.SwarmIcons.createGraphIconSvg(r.agent, n.x + 22, n.y + 11, 12)
        : "";
      const labelX = iconSvg ? n.x + 38 : n.x + 24;
      const titleText = truncate(r.title || r.runId, 23);
      const elapsedText = isLive
        ? fmtDuration(runElapsedMs(r))
        : finishedIds.has(n.runId)
          ? fmtDuration(runElapsedMs(r))
          : "active";
      const subText = `${replayStatus} · ${elapsedText} · d${r.depth ?? 0}`;
      const callerDisplay = window.SwarmIcons?.normalizeCallerLabel
        ? window.SwarmIcons.normalizeCallerLabel(r.caller)
        : r.caller || "-";
      const tooltip = `${r.title || r.runId}\nAgent: ${meta.label || r.agent}\nStatus: ${replayStatus}\nCaller: ${callerDisplay}\nDepth: ${r.depth ?? 0}\nDuration: ${elapsedText}`;

      const pulseRing = isVisible && isActive
        ? `<rect class="ring" x="${n.x - 3}" y="${n.y - 3}" width="${n.w + 6}" height="${n.h + 6}" rx="10" />`
        : "";

      nodeParts.push(`
        <g class="${classes.join(" ")}" data-run-id="${esc(n.runId)}" data-node-id="${esc(n.runId)}" data-agent="${esc(agentId)}" tabindex="0" role="button" aria-label="${esc(r.title || r.runId)} (${esc(replayStatus)})">
          <title>${esc(tooltip)}</title>
          ${pulseRing}
          <rect class="node-box" x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="8" />
          <circle class="status-dot ${esc(replayStatus)}" cx="${n.x + 13}" cy="${n.y + 17}" r="3.8" />
          ${iconSvg}
          <text class="node-agent ${esc(agentCls)}" data-agent="${esc(agentId)}" x="${labelX}" y="${n.y + 20.5}">${esc(shortLabel)}</text>
          <text class="node-title" x="${n.x + 12}" y="${n.y + 37}">${esc(titleText)}</text>
          <text class="node-sub" x="${n.x + 12}" y="${n.y + 52}">${esc(subText)}</text>
        </g>
      `);
    }

    svgEl.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
    if (zoom === "fit" && fitWidth > 0) {
      svgEl.style.width = "100%";
      svgEl.style.minWidth = "0";
    } else if (typeof zoom === "number" && Number.isFinite(zoom) && zoom !== 1) {
      const px = Math.max(240, Math.round(layout.width * zoom));
      svgEl.style.width = `${px}px`;
      svgEl.style.minWidth = `${px}px`;
    } else {
      svgEl.style.width = "100%";
      svgEl.style.minWidth = "0";
    }

    svgEl.innerHTML = `${defs}<g class="edges">${edgeParts.join("")}</g><g class="nodes">${nodeParts.join("")}</g>`;

    if (typeof onSelectRun === "function") {
      svgEl.onclick = (e) => {
        const nodeEl = e.target.closest("[data-run-id]");
        if (nodeEl) {
          onSelectRun(nodeEl.getAttribute("data-run-id"));
        }
      };
      svgEl.onkeydown = (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const nodeEl = e.target.closest("[data-run-id]");
        if (nodeEl) {
          e.preventDefault();
          onSelectRun(nodeEl.getAttribute("data-run-id"));
        }
      };
    }

    return {
      steps,
      width: layout.width,
      height: layout.height,
      activeStep,
      clampedIdx,
    };
  }

  window.ExternalSwarmGraph = {
    selectRoots,
    buildTimelineSteps,
    layoutTreeGraph,
    renderSvgGraph,
  };
})();
