import {
  initialSelectedCityIds,
  mergeSessionSnapshot,
} from "./session_state.js";
import {
  placementCellCenters,
  placementDisplayTransform,
  revealedCrossingLetters,
} from "./crossword_layout.js";

(() => {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const CELL_SIZE = 26;
  const app = document.getElementById("game-app");
  if (!app) return;

  const localizationNode = document.getElementById("i18n-data");
  if (!localizationNode) throw new Error("Missing localization data.");
  const localization = JSON.parse(localizationNode.textContent);
  const locale = localization.lang;
  if (locale !== "ru" && locale !== "en") throw new Error("Unsupported game language.");
  const translations = localization.js;
  const numberFormat = new Intl.NumberFormat(locale);
  const pluralRules = new Intl.PluralRules(locale);

  const el = {
    playerState: document.getElementById("player-state"),
    message: document.getElementById("game-message"),
    loading: document.getElementById("game-loading"),
    card: document.getElementById("player-card"),
    description: document.getElementById("player-description"),
    score: document.getElementById("player-score"),
    sessionSummary: document.getElementById("session-summary"),
    sessionSummaryText: document.getElementById("session-summary-text"),
    cities: document.getElementById("assigned-cities"),
    progress: document.getElementById("route-progress"),
    progressText: document.getElementById("route-progress-text"),
    autoRoute: document.getElementById("auto-route-button"),
    join: document.getElementById("join-button"),
    musicToggle: document.getElementById("music-toggle"),
    bgm: document.getElementById("bgm-audio"),
    surrender: document.getElementById("surrender-button"),
    confirm: document.getElementById("confirm-route-button"),
    participantCount: document.getElementById("participant-count"),
    leaderboardPanel: document.getElementById("leaderboard-div"),
    leaderboard: document.getElementById("leaderboard-list"),
    mapHelp: document.getElementById("map-help"),
    mapPanel: document.querySelector(".game-panel"),
    mapScroll: document.getElementById("map-scroll"),
    mapCanvas: document.getElementById("map-canvas"),
    mapScale: document.querySelector(".map-scale-control"),
    crosswordLoading: document.getElementById("crossword-loading"),
    overlay: document.getElementById("map-overlay"),
    victoryTrainOverlay: document.getElementById("victory-train-overlay"),
    victoryOverlay: document.getElementById("victory-overlay"),
    santaTrain: document.getElementById("victory-santa-train"),
    victoryAudio: document.getElementById("victory-audio"),
    trainAudio: document.getElementById("train-audio"),
    scoresAudio: document.getElementById("scores-audio"),
    wordDialog: document.getElementById("word-dialog"),
    wordTitle: document.getElementById("word-dialog-title"),
    moveWordDialog: document.getElementById("move-word-dialog"),
    definition: document.getElementById("word-definition"),
    wordLength: document.getElementById("word-length"),
    guessForm: document.getElementById("guess-form"),
    answer: document.getElementById("word-answer"),
    submitGuess: document.getElementById("submit-guess"),
    wordFeedback: document.getElementById("word-feedback"),
    hintFeedback: document.getElementById("hint-feedback"),
    firstHint: document.getElementById("first-letter-hint"),
    lastHint: document.getElementById("last-letter-hint"),
    closeDialog: document.getElementById("close-word-dialog"),
    miniDialog: document.getElementById("mini-crossword-dialog"),
    miniRoute: document.getElementById("mini-crossword-route"),
    miniGrid: document.getElementById("mini-grid"),
    miniClose: document.getElementById("close-mini-crossword"),
  };
  el.join.dataset.joinLabel = t("start_game", el.join.textContent.trim());

  const snapshot = { session: null, player: null, crossword: [] };
  const state = {
    cities: [],
    assignedCitiesSignature: "",
    routes: [],
    selectedRouteIds: [],
    selectedCityIds: [],
    activePlacementId: null,
    busy: false,
    authExpiryReported: false,
    syncInFlight: false,
    epoch: 0,
    syncTimer: null,
    victoryTimer: null,
    victoryConfettiTimer: null,
    victoryFrame: null,
    solvedSegmentFrame: null,
    solvedSegmentQueue: [],
    solvedSegmentAnimating: false,
    animatedSolvedRouteIds: new Set(),
    summarizedRouteIds: new Set(),
    miniLayout: null,
    miniRouteIds: [],
    miniRouteLabel: "",
    miniBusy: false,
    pendingVictoryCelebration: false,
    santaTrainSessionId: null,
  };

  const pendingOperations = new Map();
  let panState = null;
  let wordDialogDrag = null;
  let wordDialogOffsetX = 0;

  function t(key, fallback = "") {
    return translations?.[key] || fallback || key;
  }

  function setFeedback(node, message, kind = "error") {
    node.textContent = message || "";
    node.dataset.kind = kind;
  }

  function showMessage(message, kind = "error") {
    // The expiry banner carries a re-login link — don't let follow-up error
    // text of the same dead session overwrite it.
    if (state.authExpiryReported) return;
    el.message.textContent = message || "";
    el.message.dataset.kind = kind;
    el.message.hidden = !message;
  }

  function clearMessage() {
    el.message.textContent = "";
    el.message.hidden = true;
    delete el.message.dataset.kind;
  }

  // A 401 means the auth cookie expired mid-game (sliding renewal keeps
  // active players in, but a long break still logs them out). Stop the
  // silent polling and say it plainly with a re-login link instead of
  // letting the page freeze and dump the player on /login/ unexplained.
  function reportAuthExpiry() {
    state.authExpiryReported = true;
    stopSyncPolling();
    const link = document.createElement("a");
    link.href = "/login/";
    link.textContent = t("login_submit");
    el.message.replaceChildren(`${t("session_expired")} `, link);
    el.message.dataset.kind = "error";
    el.message.hidden = false;
  }

  function getCsrfToken() {
    const cookieName = document.querySelector('meta[name="csrf-cookie-name"]')?.content || "csrf_token";
    const prefix = `${cookieName}=`;
    const cookie = document.cookie.split(";").map((part) => part.trim())
      .find((part) => part.startsWith(prefix));
    return cookie ? decodeURIComponent(cookie.slice(prefix.length)) : "";
  }

  async function apiRequest(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body) headers.set("Content-Type", "application/json");
    if (options.method && options.method !== "GET") headers.set("X-CSRF-Token", getCsrfToken());

    let response;
    try {
      response = await fetch(url, { ...options, headers, credentials: "same-origin", cache: "no-store" });
    } catch {
      throw new Error(t("error_fetch"));
    }

    let body;
    try {
      body = await response.json();
    } catch {
      throw new Error(t("error_response"));
    }
    if (!response.ok) {
      if (response.status === 401) reportAuthExpiry();
      const error = new Error(body?.error?.message || localErrorMessage(body?.error?.code));
      error.code = body?.error?.code;
      error.status = response.status;
      error.session = body?.session;
      error.player = body?.player;
      error.retryAfter = response.headers.get("Retry-After");
      throw error;
    }
    // A later success means the cookie was renewed elsewhere (e.g. another
    // tab logged in): allow the banner back for a future expiry.
    if (state.authExpiryReported) state.authExpiryReported = false;
    return body;
  }

  function localErrorMessage(code) {
    const messages = {
      insufficient_points: t("hint_denied"),
      route_already_solved: t("route_already_solved", t("error_request")),
      no_available_route: t("no_available_route", t("error_request")),
      crossword_generation_failed: t("error_words", t("error_request")),
    };
    return messages[code] || t("error_request");
  }

  function storageRead(key) {
    try { return window.sessionStorage.getItem(key); } catch { return pendingOperations.get(key) || null; }
  }

  function storageWrite(key, value) {
    pendingOperations.set(key, value);
    try { window.sessionStorage.setItem(key, value); } catch { /* The in-memory copy still supports a retry. */ }
  }

  function storageRemove(key) {
    pendingOperations.delete(key);
    try { window.sessionStorage.removeItem(key); } catch { /* Storage can be disabled by the browser. */ }
  }

  function createUuid() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
      const random = Math.floor(Math.random() * 16);
      return (char === "x" ? random : (random & 0x3) | 0x8).toString(16);
    });
  }

  function operationKey(action, sessionId = "") {
    const storageKey = `railway:${action}:${sessionId || "new"}`;
    let key = storageRead(storageKey);
    if (!key) {
      key = createUuid();
      storageWrite(storageKey, key);
    }
    return { key, storageKey };
  }

  function cityById(cityId) {
    return state.cities.find((city) => Number(city.id) === Number(cityId));
  }

  function routeById(routeId) {
    return state.routes.find((route) => Number(route.id) === Number(routeId));
  }

  function routeEndpoints(route) {
    return [Number(route.source_city_id), Number(route.target_city_id)];
  }

  function buildCityPath(sourceId, routeIds) {
    const path = [Number(sourceId)];
    for (const routeId of routeIds) {
      const route = routeById(routeId);
      if (!route) return [];
      const [source, target] = routeEndpoints(route);
      const tail = path.at(-1);
      const next = tail === source ? target : tail === target ? source : null;
      if (next === null || path.includes(next)) return [];
      path.push(next);
    }
    return path;
  }

  function selectable(route) {
    if (snapshot.player?.state !== "selecting_route" || !snapshot.player.source_city_id) return false;
    const existingIndex = state.selectedRouteIds.indexOf(Number(route.id));
    if (existingIndex >= 0) return true;
    if (!state.selectedCityIds.length) return false;
    const tail = state.selectedCityIds.at(-1);
    if (tail === Number(snapshot.player.target_city_id)) return false;
    const [source, target] = routeEndpoints(route);
    const next = tail === source ? target : tail === target ? source : null;
    return next !== null && !state.selectedCityIds.includes(next);
  }

  // Segments that can extend the route right now, keyed by the city their far
  // end lands on. Both the pulsing circles and the circle-tap selection read
  // from this one map: a tap on a segment's far-city circle picks that
  // segment because the thin shimmering line is a hard finger target. A
  // circle only ever extends the route — cities already on the path stay
  // silent, and trimming the draft stays a line-tap gesture.
  function routeEndsByCity() {
    const byCity = new Map();
    if (snapshot.player?.state !== "selecting_route" || !state.selectedCityIds.length) return byCity;
    const tail = state.selectedCityIds.at(-1);
    for (const route of state.routes) {
      if (state.selectedRouteIds.includes(Number(route.id))) continue;
      if (!selectable(route)) continue;
      const [source, target] = routeEndpoints(route);
      const far = source === tail ? target : target === tail ? source : null;
      if (far !== null && !byCity.has(far)) byCity.set(far, Number(route.id));
    }
    return byCity;
  }

  function saveDraftRoute() {
    const sessionId = snapshot.session?.id;
    if (!sessionId) return;
    storageWrite(`railway:draft-route:${sessionId}`, JSON.stringify(state.selectedRouteIds));
  }

  function restoreDraftRoute() {
    const sessionId = snapshot.session?.id;
    if (!sessionId || snapshot.player?.state !== "selecting_route") return;
    try {
      const stored = storageRead(`railway:draft-route:${sessionId}`);
      const routeIds = stored ? JSON.parse(stored) : [];
      const cityIds = buildCityPath(snapshot.player.source_city_id, routeIds);
      if (Array.isArray(routeIds) && routeIds.length && cityIds.length === routeIds.length + 1
        && cityIds.at(-1) !== Number(snapshot.player.source_city_id)) {
        state.selectedRouteIds = routeIds.map(Number);
        state.selectedCityIds = cityIds;
      }
    } catch {
      state.selectedRouteIds = [];
      state.selectedCityIds = initialSelectedCityIds(
        snapshot.player?.state,
        snapshot.player?.source_city_id,
      );
    }
  }

  function svgElement(tag, attributes = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
    return node;
  }

  function routeIsSolved(routeId) {
    const words = snapshot.crossword.filter((placement) => Number(placement.route_id) === Number(routeId));
    return words.length > 0 && words.every((placement) => placement.is_guessed);
  }

  function solvedRouteIds(placements = snapshot.crossword) {
    const wordsByRoute = new Map();
    for (const placement of placements) {
      const routeId = Number(placement.route_id);
      if (!wordsByRoute.has(routeId)) wordsByRoute.set(routeId, []);
      wordsByRoute.get(routeId).push(placement);
    }
    return new Set([...wordsByRoute]
      .filter(([, words]) => words.length > 0 && words.every((word) => word.is_guessed))
      .map(([routeId]) => routeId));
  }

  function rememberSolvedSegments(animate) {
    for (const routeId of solvedRouteIds()) {
      if (state.animatedSolvedRouteIds.has(routeId)) continue;
      state.animatedSolvedRouteIds.add(routeId);
      if (animate) state.solvedSegmentQueue.push(routeId);
    }
    if (animate) playNextSolvedSegmentTrain();
  }

  function formatWordsSolved(count) {
    const form = pluralRules.select(count);
    const template = t(`summary_words_solved_${form}`, t("summary_words_solved_other"));
    return template.replace("{count}", numberFormat.format(count));
  }

  function updateSessionSummary() {
    if (!el.sessionSummary || !el.sessionSummaryText) return;
    const player = snapshot.player;
    if (player?.state === "won") {
      const routeIds = new Set((player.route_ids || []).map(Number));
      const words = snapshot.crossword.filter((placement) => routeIds.has(Number(placement.route_id)));
      const solved = words.filter((placement) => placement.is_guessed).length;
      el.sessionSummaryText.textContent = words.length
        ? `${t("summary_route_label")} · ${formatWordsSolved(solved)} · `
          + `${t("session_score")}: ${numberFormat.format(Math.max(0, Number(player.session_score) || 0))}`
        : "";
      el.sessionSummary.hidden = !words.length;
      return;
    }
    for (const routeId of solvedRouteIds()) {
      if (state.summarizedRouteIds.has(routeId)) continue;
      state.summarizedRouteIds.add(routeId);
      const route = routeById(routeId);
      const source = route && cityById(route.source_city_id);
      const target = route && cityById(route.target_city_id);
      const words = snapshot.crossword.filter((placement) => Number(placement.route_id) === routeId);
      const label = source && target
        ? `${t("summary_segment_label")} ${source.name} — ${target.name}`
        : t("summary_segment_label");
      el.sessionSummaryText.textContent = `${label} · ${formatWordsSolved(words.length)} · `
        + `${t("session_score")}: ${numberFormat.format(Math.max(0, Number(player?.session_score) || 0))}`;
      el.sessionSummary.hidden = false;
    }
  }

  function resetSessionSummary() {
    state.summarizedRouteIds.clear();
    if (!el.sessionSummary || !el.sessionSummaryText) return;
    el.sessionSummaryText.textContent = "";
    el.sessionSummary.hidden = true;
  }

  // --- mini-crossword dialog of a route segment ---------------------------------

  function miniCrosswordSourceCityIds() {
    if (snapshot.player?.state !== "playing") return new Set();
    const routeIds = (snapshot.player.route_ids || []).map(Number);
    const cityPath = buildCityPath(snapshot.player.source_city_id, routeIds);
    const sourceIds = new Set();
    for (let index = 0; index < routeIds.length && index + 1 < cityPath.length; index += 1) {
      sourceIds.add(Number(cityPath[index]));
    }
    return sourceIds;
  }

  function outgoingSegmentsForCity(cityId) {
    const player = snapshot.player;
    const routeIds = (player?.route_ids || []).map(Number);
    const cityPath = buildCityPath(player?.source_city_id, routeIds);
    const segments = [];
    for (let index = 0; index < routeIds.length && index + 1 < cityPath.length; index += 1) {
      if (Number(cityPath[index]) !== cityId) continue;
      const from = cityById(cityPath[index]);
      const to = cityById(cityPath[index + 1]);
      if (from && to) segments.push({ routeId: routeIds[index], from, to });
    }
    return segments;
  }

  function openMiniCrosswordForCity(cityId, event) {
    if (snapshot.player?.state !== "playing") return;
    const segments = outgoingSegmentsForCity(cityId);
    if (!segments.length) return;
    let chosen = segments[0];
    if (segments.length > 1 && event) {
      const group = event.target.closest("[data-city-id]");
      const circle = group && group.querySelector("circle");
      const rect = circle && circle.getBoundingClientRect();
      const vx = rect ? event.clientX - (rect.left + rect.width / 2) : 0;
      const vy = rect ? event.clientY - (rect.top + rect.height / 2) : 0;
      if (vx || vy) {
        // The map scales uniformly, so screen and map vectors share angles: pick
        // the outgoing segment that best matches the side of the city clicked.
        let bestScore = -Infinity;
        for (const segment of segments) {
          const dx = Number(segment.to.left) - Number(segment.from.left);
          const dy = Number(segment.to.top) - Number(segment.from.top);
          const score = vx * dx + vy * dy;
          if (score > bestScore) {
            bestScore = score;
            chosen = segment;
          }
        }
      }
    }
    void openMiniCrossword(chosen);
  }

  async function openMiniCrossword(segment) {
    if (state.miniBusy) return;
    const sessionId = snapshot.session?.id;
    if (!sessionId) return;
    state.miniBusy = true;
    try {
      const query = `session_id=${encodeURIComponent(sessionId)}&route_id=${segment.routeId}`;
      const result = await apiRequest(`/game/mini-crossword/?${query}`);
      if (snapshot.session?.id !== sessionId) return;
      state.miniLayout = result.mini_crossword || null;
      state.miniRouteIds = (result.mini_crossword?.route_ids || [segment.routeId]).map(Number);
      state.miniRouteLabel = miniBundleLabel(state.miniRouteIds, segment);
      renderMiniCrossword();
      el.miniDialog.showModal();
    } catch (error) {
      showMessage(error.message);
    } finally {
      state.miniBusy = false;
    }
  }

  function formatSegmentsCount(count) {
    const form = pluralRules.select(count);
    const template = t(`segments_count_${form}`, t("segments_count_other"));
    return template.replace("{count}", numberFormat.format(count));
  }

  // «Баку — Сочи» for one segment; «Баку → Москва · 3 участка» for a bundle.
  function miniBundleLabel(routeIds, segment) {
    if (routeIds.length <= 1) return `${segment.from.name} — ${segment.to.name}`;
    const allRoutes = (snapshot.player?.route_ids || []).map(Number);
    const cityPath = buildCityPath(snapshot.player?.source_city_id, allRoutes);
    const startIndex = allRoutes.indexOf(routeIds[0]);
    const start = (startIndex >= 0 && cityById(cityPath[startIndex])) || segment.from;
    const end = (startIndex >= 0 && cityById(cityPath[startIndex + routeIds.length])) || segment.to;
    return `${start.name} → ${end.name} · ${formatSegmentsCount(routeIds.length)}`;
  }

  function renderMiniCrossword() {
    const layout = state.miniLayout;
    if (!layout || !el.miniGrid) return;
    el.miniRoute.textContent = state.miniRouteLabel || "";
    const byPlacementId = new Map(
      snapshot.crossword.map((placement) => [String(placement.placement_id), placement]),
    );
    const cells = new Map();
    for (const word of layout.words || []) {
      const placement = byPlacementId.get(String(word.placement_id));
      const solved = placement?.is_guessed && placement.word_text
        ? Array.from(placement.word_text)
        : null;
      const letterCount = Number(word.letter_count);
      let firstHint = null;
      let lastHint = null;
      for (const hint of placement?.hints || []) {
        if (hint.hint_type === "first_letter") firstHint = hint.value.toLocaleUpperCase(locale);
        if (hint.hint_type === "last_letter") lastHint = hint.value.toLocaleUpperCase(locale);
      }
      for (let index = 0; index < letterCount; index += 1) {
        const x = word.direction === "across" ? word.x + index : word.x;
        const y = word.direction === "across" ? word.y : word.y + index;
        const key = `${x},${y}`;
        if (!cells.has(key)) cells.set(key, { letter: null, verified: false, placementId: null, startAcross: false, startDown: false });
        const cell = cells.get(key);
        // Word-start markers: index 0 of each word claims its first cell;
        // the render loop shows the pale-green arrow only while the cell
        // is still empty (letters take over as the grid fills).
        if (index === 0) {
          if (word.direction === "across") cell.startAcross = true;
          else cell.startDown = true;
        }
        // Verified letters (from solved words) outrank hint letters, so a cell
        // shared with a solved word always renders as verified green.
        if (solved) {
          cell.letter = solved[index];
          cell.verified = true;
        } else if (!cell.letter) {
          if (index === 0 && firstHint) {
            cell.letter = firstHint;
          } else if (index === letterCount - 1 && lastHint) {
            cell.letter = lastHint;
          }
        }
        if (!cell.placementId && placement && !placement.is_guessed) {
          cell.placementId = word.placement_id;
        }
      }
    }
    // Size the dialog and cells to the grid so cells keep their native 34px on
    // desktop; on narrow screens cells shrink a little (and letters scale with
    // them via --mini-cell) instead of overflowing the screen. Extreme-wide
    // grids scroll inside the grid area only.
    const cols = layout.width;
    const viewportCap = Math.max(260, window.innerWidth - 32);
//    const dialogWidth = Math.min(cols * 34 + (cols - 1) * 3 + 54, viewportCap);
    const dialogWidth = Math.min(cols * 35 + (cols - 1) * 3 + 74, viewportCap);
    const contentWidth = dialogWidth - 46; // padding 22×2 + dialog border 2
    const cellSize = Math.min(34, Math.max(24, Math.floor((contentWidth - (cols - 1) * 3) / cols)));
    el.miniDialog.style.width = `${dialogWidth}px`;
    el.miniGrid.style.gridTemplateColumns = `repeat(${cols}, ${cellSize}px)`;
    el.miniGrid.style.setProperty("--mini-cell", `${cellSize}px`);
    el.miniGrid.replaceChildren();
    for (let y = 0; y < layout.height; y += 1) {
      for (let x = 0; x < layout.width; x += 1) {
        const cell = cells.get(`${x},${y}`);
        const node = document.createElement("div");
        node.className = "mini-cell";
        if (!cell) {
          node.classList.add("is-blank");
        } else {
          if (cell.letter) {
            // Verified letters (solved words) render green with a background;
            // hint letters stay amber on plain background — the word still
            // needs to be submitted for checking.
            node.classList.add(cell.verified ? "is-filled" : "is-hinted");
            node.textContent = cell.letter;
          }
          if (cell.placementId) {
            node.classList.add("is-clickable");
            node.dataset.miniPlacementId = cell.placementId;
          }
          if (!cell.letter) {
            if (cell.startAcross && cell.startDown) node.classList.add("is-start-both");
            else if (cell.startAcross) node.classList.add("is-start-across");
            else if (cell.startDown) node.classList.add("is-start-down");
          }
        }
        el.miniGrid.append(node);
      }
    }
  }

  function drawCrossword() {
    const layer = svgElement("g", { "aria-label": t("crossword_cells") });
    const crossingLetters = revealedCrossingLetters(snapshot.crossword);
    const drawnCrossings = new Set();
    for (const placement of snapshot.crossword) {
      const route = routeById(placement.route_id);
      const source = route && cityById(route.source_city_id);
      const target = route && cityById(route.target_city_id);
      if (!route || !source || !target) continue;

      const centers = placementCellCenters(placement, source, target, CELL_SIZE);
      if (centers.length !== Number(placement.letter_count)) continue;
      const { origin, angle } = placementDisplayTransform(placement, centers, source, target);
      const canOpen = snapshot.player?.state === "playing" && !placement.is_guessed;
      const group = svgElement("g", {
        class: `crossword-word${placement.is_guessed ? " is-guessed" : ""}`,
        transform: `translate(${origin.x} ${origin.y}) rotate(${angle})`,
        "data-placement-id": placement.placement_id,
        role: "button",
        tabindex: canOpen ? "0" : "-1",
        "aria-label": `${placement.definition}. ${placement.letter_count} ${t("crossword_area_label")}`,
        "aria-pressed": placement.is_guessed ? "true" : "false",
      });
      const revealed = placement.is_guessed ? Array.from(placement.word_text || "") : [];
      for (let index = 0; index < placement.letter_count; index += 1) {
        const x = index * CELL_SIZE - CELL_SIZE / 2;
        const isCrossingCell = placement.crossing_id
          && Number(placement.crossing_index) === index;
        const crossingAlreadyDrawn = isCrossingCell && drawnCrossings.has(placement.crossing_id);
        if (!crossingAlreadyDrawn) {
          group.append(svgElement("rect", {
            x, y: -CELL_SIZE / 2, width: CELL_SIZE, height: CELL_SIZE, rx: 4, class: "crossword-cell",
          }));
          if (isCrossingCell) drawnCrossings.add(placement.crossing_id);
        } else {
          // Keep the one visible square clickable for this word as well.
          group.append(svgElement("rect", {
            x, y: -CELL_SIZE / 2, width: CELL_SIZE, height: CELL_SIZE, rx: 4,
            class: "crossword-cell-hit-area", fill: "transparent", stroke: "none",
            "pointer-events": "all",
          }));
        }
        const letter = isCrossingCell
          ? crossingLetters.get(placement.crossing_id)
          : revealed[index];
        if (letter && !crossingAlreadyDrawn) {
          const label = svgElement("text", {
            x: x + CELL_SIZE / 2, y: -1.5, class: "crossword-cell-text",
          });
          label.style.fontSize = `${Math.min(20, CELL_SIZE * 0.8)}px`;
          label.textContent = letter;
          group.append(label);
        }
      }
      layer.append(group);
    }
    return layer;
  }

  // Decorative trees along fully solved segments: "this stretch is built".
  // Derived purely from the snapshot (restored after reload for free),
  // never persisted, and never overlapping crossword cells or cities.
  function drawSolvedTrees() {
    const layer = svgElement("g", { class: "solved-trees", "aria-hidden": "true" });
    if (!snapshot.crossword.length) return layer;

    // Trees sit close to the line in a dense alternating forest; where they
    // meet crossword cells the layer order hides them under the opaque cells.
    const spacing = 100;
    const sideOffset = 34;
    const margin = 90;
    for (const routeId of solvedRouteIds()) {
      const route = routeById(routeId);
      const source = route && cityById(route.source_city_id);
      const target = route && cityById(route.target_city_id);
      if (!route || !source || !target) continue;
      const x1 = Number(source.left);
      const y1 = Number(source.top);
      const x2 = Number(target.left);
      const y2 = Number(target.top);
      const length = Math.hypot(x2 - x1, y2 - y1);
      if (length <= margin * 2) continue;
      const ux = (x2 - x1) / length;
      const uy = (y2 - y1) / length;
      const nx = -uy;
      const ny = ux;
      let index = 0;
      for (let t = margin; t <= length - margin; t += spacing) {
        for (const side of [-1, 1]) {
          const x = x1 + ux * t + nx * sideOffset * side;
          const y = y1 + uy * t + ny * sideOffset * side;
          const tree = svgElement("text", {
            x, y,
            class: "solved-tree",
            "font-size": 30,
            "text-anchor": "middle",
            "dominant-baseline": "central",
          });
          // Checkerboard: each side alternates along the line, and the pair
          // across the line is always mixed forest ↔ evergreen.
          tree.textContent = (index % 2 === 0) !== (side === 1) ? "🌲" : "🌳";
          layer.append(tree);
        }
        index += 1;
      }
    }
    return layer;
  }

  function drawMap() {
    el.overlay.replaceChildren();
    const routeLayer = svgElement("g", { "aria-label": t("route_aria_label") });
    const cityLayer = svgElement("g", { "aria-label": t("city_aria_label") });
    const displayRoutes = snapshot.player?.state === "selecting_route"
      ? state.selectedRouteIds
      : (snapshot.player?.route_ids || []);
    const visited = new Set(snapshot.player?.state === "selecting_route"
      ? state.selectedCityIds
      : buildCityPath(snapshot.player?.source_city_id, displayRoutes));

    for (const route of state.routes) {
      const source = cityById(route.source_city_id);
      const target = cityById(route.target_city_id);
      if (!source || !target) continue;
      const canSelect = selectable(route);
      const line = svgElement("line", {
        x1: source.left, y1: source.top, x2: target.left, y2: target.top,
        class: `map-route${displayRoutes.includes(Number(route.id)) ? " is-selected" : ""}${canSelect ? " is-selectable" : ""}${routeIsSolved(route.id) ? " is-solved" : ""}`,
        "data-route-id": route.id,
        tabindex: canSelect ? "0" : "-1",
        role: canSelect ? "button" : "img",
        "aria-label": `${t("line_aria_label")} ${source.name} — ${target.name}`,
      });
      line.addEventListener("keydown", (event) => {
        if (canSelect && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          selectRoute(Number(route.id));
        }
      });
      routeLayer.append(line);
    }

    const miniSourceCityIds = miniCrosswordSourceCityIds();
    const routeEnds = routeEndsByCity();
    for (const city of state.cities) {
      const left = Number(city.left);
      const top = Number(city.top);
      const classes = ["map-city"];
      if (Number(city.id) === Number(snapshot.player?.source_city_id)) classes.push("is-start");
      if (Number(city.id) === Number(snapshot.player?.target_city_id)) classes.push("is-target");
      if (visited.has(Number(city.id))) classes.push("is-visited");
      if (routeEnds.has(Number(city.id))) classes.push("is-route-end");
      const isMiniSource = miniSourceCityIds.has(Number(city.id));
      if (isMiniSource) classes.push("is-mini-source");
      const group = svgElement("g", {
        "aria-label": isMiniSource ? `${city.name} — ${t("mini_city_hint")}` : city.name,
        "data-city-id": city.id,
        ...(isMiniSource ? { role: "button", tabindex: "0", class: "is-mini-source" } : {}),
      });
      if (isMiniSource) {
        group.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openMiniCrosswordForCity(Number(city.id), null);
          }
        });
      }
      group.append(svgElement("circle", { cx: left, cy: top, r: 18, class: classes.join(" ") }));
      const label = svgElement("text", {
        x: left > 3600 ? left - 24 : left + 24,
        y: top < 70 ? top + 65 : top > 2900 ? top - 30 : top - 22,
        class: "map-city-label", "text-anchor": left > 3600 ? "end" : "start", "font-size": 14,
        "stroke-width": 4,
      });
      label.textContent = city.name;
      group.append(label);
      cityLayer.append(group);
    }
    // Trees render below the crossword: cells are opaque, so a tree meeting a
    // perpendicular word hides underneath it instead of covering the letters.
    el.overlay.append(routeLayer, drawSolvedTrees(), drawCrossword(), cityLayer);
  }

  function renderWordLength(count) {
    const form = pluralRules.select(count);
    const template = t(`word_length_${form}`, t("word_length_other"));
    const marker = "{count}";
    const markerIndex = template.indexOf(marker);
    if (markerIndex === -1) {
      el.wordLength.textContent = template;
      return;
    }

    const emphasizedCount = document.createElement("strong");
    emphasizedCount.className = "word-length-count";
    emphasizedCount.textContent = numberFormat.format(count);
    el.wordLength.replaceChildren(
      document.createTextNode(template.slice(0, markerIndex)),
      emphasizedCount,
      document.createTextNode(template.slice(markerIndex + marker.length)),
    );
  }

  function formatState(playerState) {
    const labels = {
      watching_stats: t("watching_stats"),
      selecting_route: t("selecting_route"),
      playing: t("playing"),
      finishing: t("finishing"),
      won: t("status_won"),
    };
    return labels[playerState] || t("status_unknown");
  }

  function renderLeaderboard(rows) {
    el.leaderboard.replaceChildren();
    if (!rows?.length) {
      const item = document.createElement("li");
      item.className = "leaderboard-empty";
      item.textContent = t("leaderboard_empty");
      el.leaderboard.append(item);
      return;
    }
    for (const row of rows) {
      const item = document.createElement("li");
      const content = document.createElement("span");
      const username = document.createElement("span");
      const score = document.createElement("span");
      content.className = "leaderboard-row";
      username.className = "leaderboard-username";
      score.className = "leaderboard-score";
      username.textContent = row.username;
      score.textContent = numberFormat.format(row.score);
      content.append(username, score);
      item.append(content);
      el.leaderboard.append(item);
    }
  }

  function renderAssignedCities() {
    const player = snapshot.player;
    const source = cityById(player?.source_city_id);
    const target = cityById(player?.target_city_id);
    const signature = snapshot.session && source && target
      ? JSON.stringify([source.id, source.name, target.id, target.name])
      : "";
    if (signature === state.assignedCitiesSignature) {
      const shouldHide = !signature;
      if (el.cities.hidden !== shouldHide) el.cities.hidden = shouldHide;
      return;
    }

    state.assignedCitiesSignature = signature;
    el.cities.replaceChildren();
    if (!signature) {
      el.cities.hidden = true;
      return;
    }

    el.cities.hidden = false;
    for (const [label, city] of [[t("start_city"), source], [t("end_city"), target]]) {
      const item = document.createElement("div");
      const name = document.createElement("span");
      const role = document.createElement("small");
      item.className = "assigned-city";
      name.textContent = city.name;
      role.textContent = label;
      item.append(name, role);
      el.cities.append(item);
    }
  }

  function updateRouteControls() {
    const selecting = snapshot.player?.state === "selecting_route";
    const pathComplete = selecting
      && state.selectedCityIds.at(-1) === Number(snapshot.player.target_city_id);
    el.progress.hidden = !selecting;
    el.autoRoute.hidden = !selecting;
    el.autoRoute.disabled = state.busy;
    el.progressText.textContent = pathComplete
      ? t("route_success")
      : `${t("route_paths")}: ${numberFormat.format(state.selectedRouteIds.length)}. ${t("route_select")}`;
    el.confirm.hidden = !selecting;
    el.confirm.disabled = !pathComplete || state.busy;
    el.surrender.hidden = snapshot.player?.state !== "playing";
    el.join.hidden = Boolean(snapshot.session && snapshot.player?.state !== "won");
    el.join.textContent = snapshot.player?.state === "won" ? t("new_game") : el.join.dataset.joinLabel;
  }

  function renderPlayer() {
    const player = snapshot.player || { state: "watching_stats" };
    const session = snapshot.session;
    el.card.hidden = false;
    el.playerState.textContent = formatState(player.state);
    el.description.textContent = player.state === "won"
      ? t("message_won")
      : t(`help_${player.state}`, t("help_watching_stats"));
    const hideLeaderboard = player.state === "selecting_route";
    if (el.leaderboardPanel.hidden !== hideLeaderboard) {
      el.leaderboardPanel.hidden = hideLeaderboard;
    }
    const score = Math.max(0, Number(player.session_score) || 0);
    el.score.hidden = !session;
    el.score.textContent = `${t("session_score")}: ${numberFormat.format(score)}`;
    if (player.state === "won") {
      showMessage(t("victory_message"), "victory");
    } else if (el.message.dataset.kind === "victory") {
      clearMessage();
    }
    renderAssignedCities();
    updateRouteControls();
    el.mapHelp.textContent = player.state === "playing"
      ? t("map_help_playing")
      : player.state === "watching_stats" || player.state === "won"
        ? t("map_help_stat")
        : t("help_selecting_route");
    drawMap();
    if (el.wordDialog.open) renderActivePlacement();
  }

  function resetLocalSession() {
    snapshot.session = null;
    snapshot.player = { state: "watching_stats", session_score: 0 };
    snapshot.crossword = [];
    state.selectedRouteIds = [];
    state.selectedCityIds = [];
    state.activePlacementId = null;
    state.santaTrainSessionId = null;
    state.animatedSolvedRouteIds.clear();
    resetSessionSummary();
    state.miniLayout = null;
    state.miniRouteIds = [];
    state.miniRouteLabel = "";
    if (el.miniDialog?.open) el.miniDialog.close();
    if (el.wordDialog.open) el.wordDialog.close();
    el.victoryOverlay.hidden = true;
    clearVictoryTimers();
    setCloudsWanted(false);
    syncMusic();
    renderPlayer();
  }

  function clearVictoryTimers() {
    if (state.victoryFrame !== null) window.cancelAnimationFrame(state.victoryFrame);
    clearSolvedSegmentAnimations();
    if (state.victoryTimer !== null) window.clearTimeout(state.victoryTimer);
    if (state.victoryConfettiTimer !== null) window.clearInterval(state.victoryConfettiTimer);
    state.victoryFrame = null;
    state.victoryTimer = null;
    state.victoryConfettiTimer = null;
    el.victoryTrainOverlay.replaceChildren();
    el.victoryOverlay.hidden = true;
    el.santaTrain.hidden = true;
    el.santaTrain.classList.remove("is-animating");
    el.santaTrain.onanimationend = null;
    el.trainAudio.pause();
    el.trainAudio.currentTime = 0;
    el.victoryAudio.onended = null;
    el.victoryAudio.pause();
    el.victoryAudio.currentTime = 0;
  }

  // --- Weather clouds: drift across the page only while the game is being played. ---
  // Pure CSS cannot randomize the flight height or the pauses between entries,
  // so each pass is a Web Animations API animation launched by a small scheduler:
  // random top per pass, random pause (10–25 s) after each finish, next pass.
  // prefers-reduced-motion hides the clouds via CSS and stops the scheduler here.
  const CLOUD_PAUSE_MS = [10000, 25000];
  const CLOUD_PERSONAS = [
    { className: "cloud-1", passSeconds: 24, initialDelayMs: 0 },
    { className: "cloud-2", passSeconds: 32, initialDelayMs: 7000 },
    { className: "cloud-3", passSeconds: 42, initialDelayMs: 15000 },
  ];
  const cloudReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const cloudMobile = window.matchMedia("(max-width: 768px)");
  const clouds = CLOUD_PERSONAS.map((persona) => ({
    ...persona,
    element: document.querySelector(`.${persona.className}`),
    animation: null,
    timer: null,
  }));
  let cloudsWanted = false;
  let cloudsActive = false;

  // The flight line drifts: every pass starts at the platform base and drops
  // by a fresh random offset of 0–150px, so consecutive passes differ.
  const CLOUD_LINE_DRIFT_PX = 150;

  function launchCloud(cloud) {
    if (!cloudsActive || !cloud.element) return;
    // Desktop clouds ride 100px lower (user request); phones keep their base.
    const baseTop = cloudMobile.matches ? 6 : 110;
    const topPx = Math.round(baseTop + Math.random() * CLOUD_LINE_DRIFT_PX);
    cloud.element.style.top = `${topPx}px`;
    // SVG elements have no `hidden` IDL property — toggle the attribute itself.
    cloud.element.removeAttribute("hidden");
    const durationMs = cloud.passSeconds * (0.85 + Math.random() * 0.3) * 1000;
    const distancePx = window.innerWidth + 350;
    cloud.animation = cloud.element.animate(
      [
        { transform: "translateX(0)" },
        { transform: `translateX(${distancePx}px)` },
      ],
      { duration: durationMs, easing: "linear" }
    );
    cloud.animation.onfinish = () => {
      cloud.animation = null;
      scheduleCloud(cloud);
    };
  }

  function scheduleCloud(cloud) {
    if (!cloudsActive) return;
    const pauseMs = CLOUD_PAUSE_MS[0] + Math.random() * (CLOUD_PAUSE_MS[1] - CLOUD_PAUSE_MS[0]);
    cloud.timer = window.setTimeout(() => {
      cloud.timer = null;
      launchCloud(cloud);
    }, pauseMs);
  }

  function syncClouds() {
    const shouldRun = cloudsWanted && !cloudReducedMotion.matches;
    if (shouldRun && !cloudsActive) {
      cloudsActive = true;
      for (const cloud of clouds) {
        cloud.timer = window.setTimeout(() => {
          cloud.timer = null;
          launchCloud(cloud);
        }, cloud.initialDelayMs);
      }
      return;
    }
    if (!shouldRun && cloudsActive) {
      cloudsActive = false;
      for (const cloud of clouds) {
        if (cloud.timer !== null) window.clearTimeout(cloud.timer);
        cloud.timer = null;
        cloud.animation?.cancel();
        cloud.animation = null;
        cloud.element.setAttribute("hidden", "");
      }
    }
  }

  function setCloudsWanted(wanted) {
    if (cloudsWanted === wanted) return;
    cloudsWanted = wanted;
    syncClouds();
  }

  cloudReducedMotion.addEventListener?.("change", syncClouds);

  // --- Calm background music (opt-in, quiet loop) ---------------------------
  // Plays only while choosing a route or solving: it falls silent on victory
  // (the fanfare and the train own that moment), on surrender and outside a
  // game. The preference lives in localStorage and defaults to OFF; a fresh
  // random track is picked once per game (see joinGame).
  const BGM_FILES = [1, 2, 3, 4, 5, 6, 7].map((n) => `/static/audio/${n}.mp3`);
  const BGM_VOLUME = 0.2;
  const BGM_STORAGE_KEY = "railway:music";

  function readMusicPreference() {
    try { return window.localStorage.getItem(BGM_STORAGE_KEY) === "1"; } catch { return false; }
  }

  function writeMusicPreference(wanted) {
    try { window.localStorage.setItem(BGM_STORAGE_KEY, wanted ? "1" : "0"); } catch { /* storage can be blocked */ }
  }

  state.musicWanted = readMusicPreference();

  function pickBgmTrack() {
    el.bgm.src = BGM_FILES[Math.floor(Math.random() * BGM_FILES.length)];
  }

  function updateMusicToggle() {
    el.musicToggle.textContent = state.musicWanted ? "🔊" : "🔇";
    el.musicToggle.setAttribute("aria-pressed", state.musicWanted ? "true" : "false");
  }

  function syncMusic() {
    const active = state.musicWanted
      && ["selecting_route", "playing"].includes(snapshot.player?.state);
    if (active) {
      if (!el.bgm.getAttribute("src")) pickBgmTrack();
      el.bgm.volume = BGM_VOLUME;
      el.bgm.play()?.catch?.(() => {});
    } else if (!el.bgm.paused) {
      el.bgm.pause();
    }
  }

  updateMusicToggle();
  el.musicToggle.addEventListener("click", () => {
    state.musicWanted = !state.musicWanted;
    writeMusicPreference(state.musicWanted);
    updateMusicToggle();
    // Runs right inside the click gesture: iOS Safari only allows playback
    // started from a user-gesture handler.
    syncMusic();
  });

  // --- Teaching bubbles near the assigned start city (4 seconds). ---
  // Shown on entering route selection and on entering the playing state,
  // right next to the departure city circle.
  function showCityHint(cityId, textKey) {
    const circle = document.querySelector(`[data-city-id="${cityId}"] circle`);
    const text = t(textKey);
    if (!circle || !text) return;
    // The playing transition does not auto-focus the map: the player may have
    // scrolled far away while building the route. Bring the city into the
    // visible map area before measuring, so the bubble really sits next to it.
    if (el.mapScroll) {
      const cr = circle.getBoundingClientRect();
      const mr = el.mapScroll.getBoundingClientRect();
      const outside = cr.bottom < mr.top || cr.top > mr.bottom || cr.right < mr.left || cr.left > mr.right;
      if (outside) {
        el.mapScroll.scrollLeft += (cr.x - cr.width / 2) - (mr.x + mr.width / 2);
        el.mapScroll.scrollTop += (cr.y - cr.height / 2) - (mr.y + mr.height / 2);
      }
    }
    const hint = document.createElement("div");
    hint.className = "city-hint";
    hint.textContent = text;
    if (cloudMobile.matches) {
      // Phones: simply centre the bubble — next-to-the-city placement would
      // glue it to the screen edge on a narrow display.
      document.body.append(hint);
      const w = hint.offsetWidth;
      hint.style.left = `${Math.max(8, Math.round((window.innerWidth - w) / 2))}px`;
      hint.style.top = `${Math.max(56, Math.round(window.innerHeight * 0.12))}px`;
    } else {
      // Desktop: prefer the right side of the circle; fall back to the left,
      // then clamp. Re-query the circle every frame (drawMap rebuilds the
      // whole overlay) and GLUE the bubble to the city: a late sync or focus
      // pass can still scroll the map right after the join (observed +177px
      // about two seconds later), and the bubble must follow the city.
      const place = () => {
        const liveCircle = document.querySelector(`[data-city-id="${cityId}"] circle`);
        if (!liveCircle) return;
        const rect = liveCircle.getBoundingClientRect();
        const bubbleWidth = 280;
        let x = rect.right + 14;
        if (x + bubbleWidth > window.innerWidth - 12) {
          x = Math.max(12, rect.left - bubbleWidth - 14);
        }
        const y = Math.min(Math.max(12, rect.top - 14), window.innerHeight - 110);
        hint.style.left = `${x}px`;
        hint.style.top = `${y}px`;
      };
      place();
      document.body.append(hint);
      (function follow() {
        if (!hint.isConnected) return;
        place();
        requestAnimationFrame(follow);
      })();
    }
    // The timeout, not animationend, owns removal (zombie-badge lesson).
    window.setTimeout(() => hint.remove(), 4200);
  }

  function cancelSolvedSegmentTrain() {
    if (state.solvedSegmentFrame !== null) {
      window.cancelAnimationFrame(state.solvedSegmentFrame);
      el.victoryTrainOverlay.replaceChildren();
    }
    state.solvedSegmentFrame = null;
    state.solvedSegmentQueue = [];
    state.solvedSegmentAnimating = false;
  }

  function clearSolvedSegmentAnimations() {
    if (state.solvedSegmentFrame !== null) {
      window.cancelAnimationFrame(state.solvedSegmentFrame);
      el.victoryTrainOverlay.replaceChildren();
    }
    state.solvedSegmentFrame = null;
    state.solvedSegmentQueue = [];
    state.solvedSegmentAnimating = false;
    state.pendingVictoryCelebration = false;
  }

  function showVictoryCelebration() {
    el.victoryOverlay.hidden = false;
    animateVictorySantaTrain();
    el.victoryAudio.onended = () => {
      el.victoryAudio.onended = null;
      el.trainAudio.currentTime = 0;
      const trainPlay = el.trainAudio.play();
      if (trainPlay?.catch) trainPlay.catch(() => {});
    };
    const play = el.victoryAudio.play();
    if (play?.catch) {
      play.catch(() => {
        el.victoryAudio.onended = null;
      });
    }
    const throwConfetti = () => {
      if (typeof window.confetti !== "function") return;
      for (const [originX, angle] of [[0.08, 60], [0.92, 120]]) {
        window.confetti({
          angle, spread: 55, startVelocity: 40, particleCount: 90, ticks: 320,
          decay: 0.94, gravity: 0.6, origin: { x: originX, y: 1 },
        });
      }
    };
    throwConfetti();
    state.victoryConfettiTimer = window.setInterval(throwConfetti, 5000);
    state.victoryTimer = window.setTimeout(() => {
      el.victoryOverlay.hidden = true;
      state.victoryTimer = null;
      if (state.victoryConfettiTimer !== null) {
        window.clearInterval(state.victoryConfettiTimer);
        state.victoryConfettiTimer = null;
      }
    }, 10000);
  }

  function animateVictorySantaTrain() {
    const sessionId = String(snapshot.session?.id || "");
    if (!sessionId || state.santaTrainSessionId === sessionId) return;
    state.santaTrainSessionId = sessionId;

    const mapBounds = el.mapScroll.getBoundingClientRect();
    el.santaTrain.style.width = `${Math.min(620, Math.max(240, window.innerWidth * 0.58))}px`;
    el.santaTrain.style.bottom = `${window.innerHeight - mapBounds.bottom + 12}px`;
    el.santaTrain.hidden = false;
    el.santaTrain.onanimationend = () => {
      el.santaTrain.hidden = true;
      el.santaTrain.classList.remove("is-animating");
      el.santaTrain.onanimationend = null;
    };
    el.santaTrain.classList.add("is-animating");
  }

  function finishVictoryTrain() {
    state.victoryFrame = null;
    el.victoryTrainOverlay.replaceChildren();
    el.trainAudio.pause();
    el.trainAudio.currentTime = 0;
    showVictoryCelebration();
  }

  function playerRouteSegments() {
    const player = snapshot.player;
    const routeIds = player?.route_ids || [];
    const cityPath = buildCityPath(player?.source_city_id, routeIds);
    const segments = [];
    for (let index = 0; index < routeIds.length; index += 1) {
      const source = cityById(cityPath[index]);
      const target = cityById(cityPath[index + 1]);
      if (!source || !target) continue;
      const sourceX = Number(source.left);
      const sourceY = Number(source.top);
      const targetX = Number(target.left);
      const targetY = Number(target.top);
      const length = Math.hypot(targetX - sourceX, targetY - sourceY);
      if (length > 0) {
        segments.push({
          routeId: Number(routeIds[index]),
          sourceX,
          sourceY,
          targetX,
          targetY,
          length,
        });
      }
    }
    return segments;
  }

  function animateTrainAcrossSegments(
    segments, trainText, duration, frameKey, onComplete, trainImage = null, finalGap = 0
  ) {
    const mapScale = el.victoryTrainOverlay.getBoundingClientRect().width / 4000;
    if (!segments.length || !mapScale) {
      onComplete();
      return;
    }

    let train;
    let noseOffset = 0;
    if (trainImage) {
      // train.png (148x39) faces left: mirror it so the nose leads on
      // rightward travel; the flip flag below re-orients it on the
      // angle-normalized segments.
      const height = 58;
      const width = Math.round(height * 148 / 39);
      noseOffset = width / 2;
      train = svgElement("image", {
        class: "victory-train",
        href: trainImage,
        width,
        height,
        x: -width / 2,
        y: -height / 2,
        preserveAspectRatio: "xMidYMid meet",
        "aria-hidden": "true",
      });
    } else {
      train = svgElement("text", {
        class: "victory-train",
        "font-size": 54,
        "text-anchor": "middle",
        "dominant-baseline": "central",
        "aria-hidden": "true",
      });
      train.textContent = trainText;
    }
    el.victoryTrainOverlay.replaceChildren(train);

    // The last segment may stop short of its target (the victory train's nose
    // halts at the terminal city rim instead of covering it).
    const segmentLengths = segments.map((segment, index) =>
      finalGap > 0 && index === segments.length - 1
        ? Math.max(1, segment.length - finalGap)
        : segment.length
    );
    const totalLength = segmentLengths.reduce((sum, length) => sum + length, 0);
    let startTime = null;
    const moveTrain = (timestamp) => {
      if (startTime === null) startTime = timestamp;
      const progress = Math.min(1, (timestamp - startTime) / duration);
      let distance = totalLength * progress;
      let segmentIndex = segments.length - 1;
      for (let index = 0; index < segments.length; index++) {
        if (distance <= segmentLengths[index]) {
          segmentIndex = index;
          break;
        }
        distance -= segmentLengths[index];
      }
      const segment = segments[segmentIndex];

      // Cap the travelled distance, not the ratio: the last segment's stop
      // point must sit finalGap short of the target city, not on top of it.
      const segmentProgress = Math.min(distance, segmentLengths[segmentIndex]) / segment.length;
      const dx = segment.targetX - segment.sourceX;
      const dy = segment.targetY - segment.sourceY;
      const centerX = segment.sourceX + dx * segmentProgress;
      const centerY = segment.sourceY + dy * segmentProgress;
      let angle = Math.atan2(dy, dx) * 180 / Math.PI;
      let reversed = false;
      if (angle > 90) {
        angle -= 180;
        reversed = true;
      } else if (angle < -90) {
        angle += 180;
        reversed = true;
      }
      // Both trains ride exactly on the route line; the old perpendicular
      // offset flipped sides between the forward and the return pass.
      const x = centerX;
      const y = centerY;
      // Image trains keep their nose first: they natively face left, so mirror
      // by default and un-mirror on the normalized (reversed) segments.
      const scaleX = trainImage ? (reversed ? 1 : -1) : 1;
      // Image trains ride nose-on-rails: the inner translate shifts the image
      // back by half its length, so the locomotive nose follows the route line
      // exactly through the intermediate cities while the tail cuts corners.
      const noseTransform = noseOffset ? ` translate(${noseOffset} 0)` : "";
      train.setAttribute(
        "transform",
        `translate(${x} ${y}) rotate(${angle}) scale(${scaleX} 1)${noseTransform}`
      );

      if (progress < 1) {
        state[frameKey] = window.requestAnimationFrame(moveTrain);
      } else {
        train.remove();
        state[frameKey] = null;
        onComplete();
      }
    };
    state[frameKey] = window.requestAnimationFrame(moveTrain);
  }

  function playNextSolvedSegmentTrain() {
    if (state.solvedSegmentAnimating) return;
    // Segment trains (and the deferred victory) wait behind the mini-crossword
    // dialog, so their animation is never hidden by the modal.
    if (el.miniDialog?.open) return;
    if (snapshot.player?.state === "won") {
      // Once the game is won, the whole-route victory train replaces the
      // little segment trains entirely.
      state.solvedSegmentQueue = [];
      if (state.pendingVictoryCelebration) {
        state.pendingVictoryCelebration = false;
        celebrateVictory();
      }
      return;
    }
    if (!state.solvedSegmentQueue.length) {
      if (state.pendingVictoryCelebration) {
        state.pendingVictoryCelebration = false;
        celebrateVictory();
      }
      return;
    }
    if (!["playing", "finishing", "won"].includes(snapshot.player?.state)) {
      clearSolvedSegmentAnimations();
      return;
    }

    const routeId = state.solvedSegmentQueue.shift();
    const segment = playerRouteSegments().find((item) => item.routeId === routeId);
    if (!segment) {
      playNextSolvedSegmentTrain();
      return;
    }

    state.solvedSegmentAnimating = true;
    const returnSegment = {
      ...segment,
      sourceX: segment.targetX,
      sourceY: segment.targetY,
      targetX: segment.sourceX,
      targetY: segment.sourceY,
    };
    animateTrainAcrossSegments(
      [segment, returnSegment],
      "🚃",
      2100,
      "solvedSegmentFrame",
      () => {
        state.solvedSegmentAnimating = false;
        playNextSolvedSegmentTrain();
      },
    );
  }

  function animateVictoryTrain() {
    const segments = playerRouteSegments();
    const duration = Math.max(3300, Math.min(7500, segments.length * 1050));
    // City circle r=18 (+stroke) → stop the nose at the terminal station rim.
    const FINAL_STATION_GAP = 26;
    animateTrainAcrossSegments(
      segments, "", duration, "victoryFrame", finishVictoryTrain, "/static/img/train.png",
      FINAL_STATION_GAP,
    );
  }

  function celebrateVictory() {
    clearVictoryTimers();
    const play = el.trainAudio.play();
    if (play?.catch) play.catch(() => {});
    animateVictoryTrain();
  }

  // Cheap content signatures for the idle-sync check below: the server's
  // /game/sync/ always returns the full snapshot (fresh objects every poll),
  // so reference equality cannot tell "nothing happened" apart.
  function crosswordRenderSignature(crossword) {
    if (!Array.isArray(crossword)) return "";
    return crossword
      .map((placement) => `${placement.placement_id}:${placement.is_guessed ? 1 : 0}:${(placement.hints || []).length}`)
      .join("|");
  }

  function playerRenderSignature(player) {
    if (!player) return "";
    return [
      player.state,
      Number(player.session_score) || 0,
      (player.route_ids || []).map(Number).join(","),
    ].join("|");
  }

  function applySnapshot(incoming, expectedEpoch, options = {}) {
    if (expectedEpoch !== state.epoch) return false;
    const previousPlayerState = snapshot.player?.state;
    const previousSessionId = snapshot.session?.id == null ? null : String(snapshot.session.id);
    if (incoming && !incoming.session && snapshot.session && options.clearMissingSession) {
      const expectedId = options.expectedSessionId;
      if (!expectedId || String(expectedId) !== String(snapshot.session.id)) return false;
      resetLocalSession();
      return true;
    }
    const merged = mergeSessionSnapshot(snapshot, incoming, options);
    if (!merged) return false;
    // Idle sync: same session, same version/status, same player face and the
    // same crossword content — the snapshot fields are still refreshed, but
    // the full SVG-overlay rebuild (drawMap) is skipped: it recreates every
    // map node on the main thread and used to stutter the clouds and the
    // map scroll once per poll even when nothing in the game had changed.
    const idleUpdate = previousSessionId !== null
      && merged.session != null
      && String(merged.session.id) === previousSessionId
      && merged.session.state_version === snapshot.session?.state_version
      && merged.session.status === snapshot.session?.status
      && playerRenderSignature(merged.player) === playerRenderSignature(snapshot.player)
      && crosswordRenderSignature(merged.crossword) === crosswordRenderSignature(snapshot.crossword);
    snapshot.session = merged.session || null;
    snapshot.player = merged.player || { state: "watching_stats", session_score: 0 };
    snapshot.crossword = merged.crossword || [];
    // Clouds live only in the playing state: gone before the victory train
    // starts (this snapshot branch runs earlier than the celebration) and on surrender.
    setCloudsWanted(snapshot.player?.state === "playing");
    syncMusic();
    const currentSessionId = snapshot.session?.id == null ? null : String(snapshot.session.id);
    if (currentSessionId !== previousSessionId) {
      clearSolvedSegmentAnimations();
      state.animatedSolvedRouteIds.clear();
      resetSessionSummary();
    }
    if (incoming?.player?.state === "selecting_route" && !Array.isArray(incoming.crossword)) {
      snapshot.crossword = [];
    }

    if (incoming?.player?.state === "selecting_route" && previousPlayerState !== "selecting_route") {
      state.selectedRouteIds = [];
      state.selectedCityIds = initialSelectedCityIds(
        incoming.player.state,
        incoming.player.source_city_id,
      );
    }
    if (snapshot.player.state !== "selecting_route") {
      state.selectedRouteIds = [];
      state.selectedCityIds = [];
      if (snapshot.session?.id) storageRemove(`railway:draft-route:${snapshot.session.id}`);
    }
    // Nothing render-relevant changed — skip drawMap/panels, keep the hooks.
    if (!idleUpdate) renderPlayer();
    // Teaching bubbles at the two key "what do I do now?" moments: cities
    // assigned → pick a green shimmering segment; crossword generated → open
    // the mini-crossword from a city circle.
    if (options.live !== false && snapshot.player.source_city_id) {
      if (snapshot.player.state === "selecting_route" && previousPlayerState !== "selecting_route") {
        showCityHint(snapshot.player.source_city_id, "hint_select_route_line");
      }
      if (snapshot.player.state === "playing" && previousPlayerState !== "playing") {
        showCityHint(snapshot.player.source_city_id, "hint_open_mini_crossword");
      }
    }
    rememberSolvedSegments(
      options.live !== false && ["playing", "finishing", "won"].includes(snapshot.player.state),
    );
    updateSessionSummary();
    if (el.miniDialog?.open && !idleUpdate) renderMiniCrossword();
    // A polling sync may first observe the intermediate "finishing" state;
    // the finale must fire on finishing → won as well, not only playing → won.
    if (
      snapshot.player.state === "won"
      && ["playing", "finishing"].includes(previousPlayerState)
      && options.live !== false
    ) {
      // The whole-route victory train replaces the last segment's little
      // train — cancel it and go straight to the finale.
      cancelSolvedSegmentTrain();
      if (el.miniDialog?.open) {
        state.pendingVictoryCelebration = true;
      } else {
        celebrateVictory();
      }
    }
    if (snapshot.player.state === "won" && previousPlayerState !== "won" && options.live !== false) {
      void refreshStats();
    }
    if (["playing", "finishing"].includes(snapshot.player.state)) startSyncPolling();
    else stopSyncPolling();
    return true;
  }

  function applyErrorProjection(error, expectedEpoch, sessionId) {
    if (!error.session && !error.player) return true;
    if (!error.session) {
      if (sessionId || snapshot.session) return false;
      snapshot.player = error.player;
      renderPlayer();
      return true;
    }
    if (!sessionId || String(error.session.id) !== String(sessionId)) return false;
    if (!error.player) return true;
    return applySnapshot({ session: error.session, player: error.player }, expectedEpoch);
  }

  // Visible zoom steps differ by screen width (50/75/100 under 900px,
  // 70/85/100 above): the .scale-mobile/.scale-desktop CSS classes decide,
  // so visibility is read from the DOM, not hardcoded per breakpoint.
  function visibleScaleRadios() {
    const radios = [...el.mapScale.querySelectorAll('input[name="map-scale"]')];
    return radios.filter((radio) => {
      const label = radio.closest("label");
      return label && getComputedStyle(label).display !== "none";
    });
  }

  function smallestVisibleScaleRadio() {
    let smallest = null;
    for (const radio of visibleScaleRadios()) {
      if (!smallest || Number(radio.value) < Number(smallest.value)) smallest = radio;
    }
    return smallest;
  }

  // Crossing the 900px boundary must not strand the checked radio inside the
  // hidden set: snap it to the closest visible step; the caller re-applies.
  function snapMapScaleToVisible() {
    const checked = el.mapScale.querySelector('input[name="map-scale"]:checked');
    if (!checked) return;
    const label = checked.closest("label");
    if (!label || getComputedStyle(label).display !== "none") return;
    const value = Number(checked.value);
    let best = null;
    let bestDistance = Infinity;
    for (const radio of visibleScaleRadios()) {
      const distance = Math.abs(Number(radio.value) - value);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = radio;
      }
    }
    if (best) best.checked = true;
  }

  function applyMapScale() {
    const selected = el.mapScale.querySelector('input[name="map-scale"]:checked');
    if (!selected) return;
    const mobileScale = window.matchMedia("(max-width: 900px)").matches ? 0.85 : 1;
    el.mapCanvas.style.zoom = String(Number(selected.value) * mobileScale);
  }

  // On phones the page stacks roughly two screens tall: the action buttons
  // live in the top panel while the map sits below the fold. After join and
  // route confirmation, walk the user down to the map so the teaching
  // bubbles float over it instead of over the sidebar. Call this only AFTER
  // the success-path DOM writes settle: scrollIntoView captures its target
  // from a forced layout, and a sidebar message landing later shifts the
  // target (observed +126px stale offset).
  function revealMapOnMobile() {
    if (!window.matchMedia("(max-width: 900px)").matches) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.mapScroll.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
  }

  function focusAssignedCities() {
    const sourceId = Number(snapshot.player?.source_city_id);
    const targetId = Number(snapshot.player?.target_city_id);
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(targetId)) return;

    const smallest = smallestVisibleScaleRadio();
    if (smallest && !smallest.checked) smallest.checked = true;
    applyMapScale();

    window.requestAnimationFrame(() => {
      const source = el.overlay.querySelector(`[data-city-id="${sourceId}"]`);
      const target = el.overlay.querySelector(`[data-city-id="${targetId}"]`);
      if (!source || !target) return;

      const sourceBounds = source.getBoundingClientRect();
      const targetBounds = target.getBoundingClientRect();
      const mapBounds = el.mapScroll.getBoundingClientRect();
      const viewport = {
        left: mapBounds.left + el.mapScroll.clientLeft,
        top: mapBounds.top + el.mapScroll.clientTop,
        right: mapBounds.left + el.mapScroll.clientLeft + el.mapScroll.clientWidth,
        bottom: mapBounds.top + el.mapScroll.clientTop + el.mapScroll.clientHeight,
      };
      const padding = 24;
      const pairBounds = {
        left: Math.min(sourceBounds.left, targetBounds.left),
        top: Math.min(sourceBounds.top, targetBounds.top),
        right: Math.max(sourceBounds.right, targetBounds.right),
        bottom: Math.max(sourceBounds.bottom, targetBounds.bottom),
      };
      const pairFits = pairBounds.right - pairBounds.left <= viewport.right - viewport.left - 2 * padding
        && pairBounds.bottom - pairBounds.top <= viewport.bottom - viewport.top - 2 * padding;

      const scrollToBounds = (bounds) => {
        const centerX = (viewport.left + viewport.right) / 2;
        const centerY = (viewport.top + viewport.bottom) / 2;
        const boundsCenterX = (bounds.left + bounds.right) / 2;
        const boundsCenterY = (bounds.top + bounds.bottom) / 2;
        const maxLeft = Math.max(0, el.mapScroll.scrollWidth - el.mapScroll.clientWidth);
        const maxTop = Math.max(0, el.mapScroll.scrollHeight - el.mapScroll.clientHeight);
        el.mapScroll.scrollLeft = Math.max(
          0,
          Math.min(maxLeft, el.mapScroll.scrollLeft + boundsCenterX - centerX),
        );
        el.mapScroll.scrollTop = Math.max(
          0,
          Math.min(maxTop, el.mapScroll.scrollTop + boundsCenterY - centerY),
        );
      };
      const fitsViewport = (bounds) => bounds.left >= viewport.left + padding
        && bounds.top >= viewport.top + padding
        && bounds.right <= viewport.right - padding
        && bounds.bottom <= viewport.bottom - padding;

      scrollToBounds(pairFits ? pairBounds : sourceBounds);
      if (pairFits && (!fitsViewport(source.getBoundingClientRect())
        || !fitsViewport(target.getBoundingClientRect()))) {
        scrollToBounds(source.getBoundingClientRect());
      }
    });
  }

  function formatLeaderboardStats(stats) {
    renderLeaderboard(stats.leaderboard);
    el.participantCount.textContent = `${t("participants")}: ${numberFormat.format(stats.participant_count || 0)}`;
  }

  async function loadGame() {
    const requestEpoch = state.epoch;
    const expectedSessionId = snapshot.session?.id || null;
    el.loading.hidden = false;
    clearMessage();
    try {
      const [mapData, stats] = await Promise.all([
        apiRequest("/game/routes/"),
        apiRequest("/game/stats/"),
      ]);
      if (requestEpoch !== state.epoch) return;
      state.cities = mapData.cities || [];
      state.routes = mapData.routes || [];
      formatLeaderboardStats(stats);
      if (!mapData.session) {
        if (!snapshot.session) {
          snapshot.player = mapData.player || { state: "watching_stats", session_score: 0 };
          snapshot.crossword = [];
          state.selectedRouteIds = [];
          state.selectedCityIds = [];
          renderPlayer();
        } else if (expectedSessionId) {
          applySnapshot({ session: null, player: mapData.player }, requestEpoch, {
            clearMissingSession: true, expectedSessionId,
          });
        }
      } else {
        const accepted = applySnapshot(mapData, requestEpoch, { live: false });
        if (accepted && mapData.player?.state === "selecting_route") restoreDraftRoute();
        if (accepted && snapshot.player?.state === "selecting_route") renderPlayer();
      }
      if (mapData.session) storageRemove("railway:join:new");
      el.loading.hidden = true;
      if (snapshot.player?.state === "playing" || snapshot.player?.state === "finishing") {
        startSyncPolling();
      } else {
        stopSyncPolling();
      }
    } catch (error) {
      if (requestEpoch !== state.epoch) return;
      el.loading.hidden = true;
      showMessage(error.message);
    }
  }

  function startSyncPolling() {
    if (state.syncTimer !== null) return;
    const configured = Number(app.dataset.syncInterval);
    const interval = Math.max(1000, Number.isFinite(configured) ? configured * 1000 : 2000);
    state.syncTimer = window.setInterval(synchronizeGame, interval);
  }

  function stopSyncPolling() {
    if (state.syncTimer !== null) window.clearInterval(state.syncTimer);
    state.syncTimer = null;
  }

  async function synchronizeGame() {
    const sessionId = snapshot.session?.id;
    if (!sessionId || state.syncInFlight
      || !["playing", "finishing"].includes(snapshot.player?.state)) return;
    const requestEpoch = state.epoch;
    state.syncInFlight = true;
    const query = new URLSearchParams({ session_id: String(sessionId) });
    if (Number.isInteger(snapshot.session.state_version)) {
      query.set("after_version", String(snapshot.session.state_version));
    }
    try {
      const result = await apiRequest(`/game/sync/?${query}`);
      if (requestEpoch !== state.epoch || String(result.session?.id) !== String(sessionId)) return;
      applySnapshot(result, requestEpoch);
      if (snapshot.player?.state === "won") stopSyncPolling();
    } catch (error) {
      if (requestEpoch !== state.epoch) return;
      if (error.status === 404) {
        const current = await apiRequest("/game/routes/").catch(() => null);
        if (current && requestEpoch === state.epoch) {
          state.cities = current.cities || state.cities;
          state.routes = current.routes || state.routes;
          if (!current.session) {
            applySnapshot({ session: null, player: current.player }, requestEpoch, {
              clearMissingSession: true, expectedSessionId: sessionId,
            });
            stopSyncPolling();
          } else if (String(current.session.id) !== String(sessionId)) {
            const replacementEpoch = ++state.epoch;
            state.busy = false;
            state.selectedRouteIds = [];
            state.selectedCityIds = [];
            state.activePlacementId = null;
            storageRemove(`railway:draft-route:${sessionId}`);
            if (el.wordDialog.open) el.wordDialog.close();

            if (applySnapshot(current, replacementEpoch, {
              allowSessionReplacement: true,
              live: false,
            }) && current.player?.state === "selecting_route") {
              state.selectedRouteIds = [];
              state.selectedCityIds = initialSelectedCityIds(
                current.player.state,
                current.player.source_city_id,
              );
              restoreDraftRoute();
              renderPlayer();
            }
          }
        }
      } else if (error.status >= 500 || !error.status) {
        showMessage(error.message, "error");
      }
    } finally {
      state.syncInFlight = false;
    }
  }

  function selectRoute(routeId) {
    if (snapshot.player?.state !== "selecting_route" || state.busy) return;
    const existingIndex = state.selectedRouteIds.indexOf(routeId);
    if (existingIndex >= 0) {
      state.selectedRouteIds = state.selectedRouteIds.slice(0, existingIndex);
      state.selectedCityIds = buildCityPath(snapshot.player.source_city_id, state.selectedRouteIds);
    } else {
      const route = routeById(routeId);
      if (!route || !selectable(route)) return;
      const [source, target] = routeEndpoints(route);
      const tail = state.selectedCityIds.at(-1);
      const next = tail === source ? target : source;
      state.selectedRouteIds.push(routeId);
      state.selectedCityIds.push(next);
    }
    saveDraftRoute();
    renderPlayer();
  }

  function handleMapClick(event) {
    if (event.ctrlKey || event.metaKey) return;
    const word = event.target.closest("[data-placement-id]");
    if (word) {
      openPlacementDialog(word.getAttribute("data-placement-id"));
      return;
    }
    const cityGroup = event.target.closest("[data-city-id]");
    if (cityGroup?.classList.contains("is-mini-source")) {
      openMiniCrosswordForCity(Number(cityGroup.getAttribute("data-city-id")), event);
      return;
    }
    const line = event.target.closest("[data-route-id]");
    if (line) {
      selectRoute(Number(line.getAttribute("data-route-id")));
      return;
    }
    // A tap on the circle of a segment's far city picks that segment: the
    // thin shimmering line is a hard finger target on touch screens.
    if (cityGroup) {
      const routeId = routeEndsByCity().get(Number(cityGroup.getAttribute("data-city-id")));
      if (routeId !== undefined) selectRoute(routeId);
    }
  }

  // Letters of a mini-crossword word revealed by SOLVED crossing words: the
  // mini layout shares cells between words, so every cell of the target word
  // covered by a solved word contributes its letter at that index.
  function miniRevealedLetters(placementId) {
    const layout = state.miniLayout;
    if (!layout?.words) return new Map();
    const target = layout.words.find((word) => String(word.placement_id) === String(placementId));
    if (!target) return new Map();
    const byPlacementId = new Map(
      snapshot.crossword.map((placement) => [String(placement.placement_id), placement]),
    );
    const solvedCells = new Map();
    for (const word of layout.words) {
      const placement = byPlacementId.get(String(word.placement_id));
      if (!placement?.is_guessed || !placement.word_text) continue;
      const letters = Array.from(placement.word_text);
      for (let index = 0; index < Number(word.letter_count); index += 1) {
        const x = word.direction === "across" ? word.x + index : word.x;
        const y = word.direction === "across" ? word.y : word.y + index;
        solvedCells.set(`${x},${y}`, letters[index]);
      }
    }
    const revealed = new Map();
    for (let index = 0; index < Number(target.letter_count); index += 1) {
      const x = target.direction === "across" ? target.x + index : target.x;
      const y = target.direction === "across" ? target.y : target.y + index;
      const letter = solvedCells.get(`${x},${y}`);
      if (letter) revealed.set(index, letter.toLocaleUpperCase(locale));
    }
    return revealed;
  }

  function renderActivePlacement() {
    const placement = snapshot.crossword.find((item) => item.placement_id === state.activePlacementId);
    if (!placement) return;
    el.wordTitle.textContent = t("word_dialog_title");
    el.definition.textContent = placement.definition;
    renderWordLength(placement.letter_count);
    const placeholders = Array(Math.max(0, Number(placement.letter_count) || 0)).fill("_");
    for (const hint of placement.hints || []) {
      if (hint.hint_type === "first_letter" && placeholders.length) {
        placeholders[0] = hint.value.toLocaleUpperCase(locale);
      } else if (hint.hint_type === "last_letter" && placeholders.length) {
        placeholders[placeholders.length - 1] = hint.value.toLocaleUpperCase(locale);
      }
    }
    // Letters opened by solved crossing words join the hints in the
    // placeholder: map perpendicular crossings (crossing_id pair) and any
    // intersections inside the open mini-crossword layout.
    const crossingLetters = revealedCrossingLetters(snapshot.crossword);
    if (placement.crossing_id && placement.crossing_index != null) {
      const letter = crossingLetters.get(placement.crossing_id);
      const index = Number(placement.crossing_index);
      if (letter && index >= 0 && index < placeholders.length) {
        placeholders[index] = letter.toLocaleUpperCase(locale);
      }
    }
    for (const [index, letter] of miniRevealedLetters(placement.placement_id)) {
      if (index >= 0 && index < placeholders.length) placeholders[index] = letter;
    }
    el.answer.placeholder = placeholders.join("");
    const active = snapshot.player?.state === "playing" && !placement.is_guessed;
    el.answer.disabled = !active || state.busy;
    el.submitGuess.disabled = !active || state.busy;
    el.firstHint.hidden = !active;
    el.lastHint.hidden = !active;
    el.firstHint.disabled = state.busy;
    el.lastHint.disabled = state.busy;
    el.firstHint.textContent = placement.hint_types_used.includes("first_letter")
      ? `${t("show_again")}: ${t("hint_first").toLocaleLowerCase(locale)}` : `✨ ${t("hint_first")}`;
    el.lastHint.textContent = placement.hint_types_used.includes("last_letter")
      ? `${t("show_again")}: ${t("hint_last").toLocaleLowerCase(locale)}` : `✨ ${t("hint_last")}`;
    if (placement.is_guessed && placement.word_text) {
      setFeedback(el.wordFeedback, `${t("answer")}: ${placement.word_text}`, "success");
    }
    const hints = (placement.hints || []).map((hint) => {
      const label = hint.hint_type === "first_letter" ? t("hint_first") : t("hint_last");
      return `${label}: ${hint.value.toLocaleUpperCase(locale)}`;
    });
    if (el.hintFeedback.dataset.kind !== "error") {
      setFeedback(el.hintFeedback, hints.join(" · "), "success");
    }
  }

  function openPlacementDialog(placementId) {
    const placement = snapshot.crossword.find((item) => item.placement_id === placementId);
    if (!placement || placement.is_guessed || snapshot.player?.state !== "playing") return;
    state.activePlacementId = placementId;
    el.answer.value = "";
    el.answer.placeholder = "_".repeat(placement.letter_count);
    setFeedback(el.wordFeedback, "", "success");
    setFeedback(el.hintFeedback, "", "success");
    renderActivePlacement();
    el.wordDialog.showModal();
    el.answer.focus();
  }

  function wordDialogOffsetLimits() {
    const controls = el.wordDialog.querySelector(".word-dialog-controls").getBoundingClientRect();
    const margin = Math.min(16, window.innerWidth / 2);
    return {
      min: margin - controls.left + wordDialogOffsetX,
      max: window.innerWidth - margin - controls.right + wordDialogOffsetX,
    };
  }

  function setWordDialogOffset(offset) {
    const { min, max } = wordDialogOffsetLimits();
    wordDialogOffsetX = Math.max(min, Math.min(max, offset));
    el.wordDialog.style.transform = `translateX(${wordDialogOffsetX}px)`;
  }

  function finishWordDialogDrag(event) {
    if (!wordDialogDrag || event.pointerId !== wordDialogDrag.pointerId) return;
    wordDialogDrag = null;
  }

  el.moveWordDialog.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    wordDialogDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startOffsetX: wordDialogOffsetX,
    };
    el.moveWordDialog.setPointerCapture(event.pointerId);
  });
  el.moveWordDialog.addEventListener("pointermove", (event) => {
    if (!wordDialogDrag || event.pointerId !== wordDialogDrag.pointerId) return;
    event.preventDefault();
    setWordDialogOffset(wordDialogDrag.startOffsetX + event.clientX - wordDialogDrag.startX);
  });
  el.moveWordDialog.addEventListener("pointerup", finishWordDialogDrag);
  el.moveWordDialog.addEventListener("pointercancel", finishWordDialogDrag);
  el.moveWordDialog.addEventListener("lostpointercapture", finishWordDialogDrag);
  el.moveWordDialog.addEventListener("keydown", (event) => {
    const offset = event.key === "ArrowLeft" ? -40 : event.key === "ArrowRight" ? 40 : 0;
    if (!offset) return;
    event.preventDefault();
    setWordDialogOffset(wordDialogOffsetX + offset);
  });

  async function joinGame() {
    if (state.busy) return;
    const oldSessionId = snapshot.session?.id || null;
    const requestEpoch = ++state.epoch;
    const operation = operationKey("join");
    state.busy = true;
    el.join.disabled = true;
    clearMessage();
    try {
      const result = await apiRequest("/game/join/", {
        method: "POST",
        headers: { "Idempotency-Key": operation.key },
      });
      if (requestEpoch !== state.epoch) return;
      if (!result.session || !result.player) throw new Error(t("error_response"));
      storageRemove(operation.storageKey);
      if (oldSessionId) storageRemove(`railway:draft-route:${oldSessionId}`);
      // A fresh party, a fresh tune: one random track loops for the whole game.
      pickBgmTrack();
      state.selectedRouteIds = [];
      state.selectedCityIds = [];
      clearVictoryTimers();
      state.santaTrainSessionId = null;
      el.victoryOverlay.hidden = true;
      if (!applySnapshot(result, requestEpoch, { allowSessionReplacement: true, live: false })) {
        await reloadSessionSnapshot(requestEpoch, result.session.id);
        focusAssignedCities();
        if (snapshot.player?.state === "selecting_route" && snapshot.player.source_city_id) {
          showCityHint(snapshot.player.source_city_id, "hint_select_route_line");
        }
        revealMapOnMobile();
        return;
      }
      focusAssignedCities();
      // The join snapshot is applied as non-live (it may replace a session),
      // so the in-applySnapshot bubble hook is skipped — show it here instead.
      if (snapshot.player?.state === "selecting_route" && snapshot.player.source_city_id) {
        showCityHint(snapshot.player.source_city_id, "hint_select_route_line");
      }
      showMessage(t("help_route_start"), "success");
      revealMapOnMobile();
    } catch (error) {
      if (requestEpoch !== state.epoch) return;
      if (error.status && error.status < 500 && error.code !== "join_result_unavailable"
        && error.code !== "victory_finishing") storageRemove(operation.storageKey);
      if (!applyErrorProjection(error, requestEpoch, oldSessionId)) return;
      showMessage(error.message);
      if (error.code === "city_pairs_exhausted") renderPlayer();
    } finally {
      if (requestEpoch === state.epoch) {
        state.busy = false;
        el.join.disabled = false;
        updateRouteControls();
      }
    }
  }

  async function autoRoute() {
    const sessionId = snapshot.session?.id;
    if (!sessionId || snapshot.player?.state !== "selecting_route" || state.busy) return;
    state.busy = true;
    updateRouteControls();
    clearMessage();
    const requestEpoch = state.epoch;
    try {
      const result = await apiRequest("/game/route/auto/", {
        method: "POST", body: JSON.stringify({ session_id: sessionId }),
      });
      if (requestEpoch !== state.epoch || String(result.session?.id) !== String(sessionId)) return;
      if (!applySnapshot(result, requestEpoch)) {
        await reloadSessionSnapshot(requestEpoch, sessionId);
        return;
      }
      const cityPath = buildCityPath(result.player.source_city_id, result.route_ids || []);
      if (cityPath.length !== result.route_ids.length + 1
        || cityPath.at(-1) !== Number(result.player.target_city_id)) {
        throw new Error(t("error_route_shape"));
      }
      state.selectedRouteIds = result.route_ids.map(Number);
      state.selectedCityIds = cityPath;
      saveDraftRoute();
      renderPlayer();
    } catch (error) {
      if (requestEpoch === state.epoch) {
        if (!applyErrorProjection(error, requestEpoch, sessionId)) {
          void reloadSessionSnapshot(requestEpoch, sessionId).catch(() => {});
          return;
        }
        showMessage(error.message);
      }
    } finally {
      if (requestEpoch === state.epoch) {
        state.busy = false;
        updateRouteControls();
      }
    }
  }

  async function confirmRoute() {
    const sessionId = snapshot.session?.id;
    if (!sessionId || snapshot.player?.state !== "selecting_route" || state.busy
      || state.selectedCityIds.at(-1) !== Number(snapshot.player.target_city_id)) return;
    const routeIds = [...state.selectedRouteIds];
    const requestEpoch = state.epoch;
    state.busy = true;
    clearMessage();
    updateRouteControls();
    el.crosswordLoading.hidden = false;
    try {
      const result = await apiRequest("/game/route/", {
        method: "POST", body: JSON.stringify({ session_id: sessionId, route_ids: routeIds }),
      });
      el.crosswordLoading.hidden = true;
      if (requestEpoch !== state.epoch || String(result.session?.id) !== String(sessionId)) return;
      storageRemove(`railway:draft-route:${sessionId}`);
      if (!applySnapshot(result, requestEpoch)) {
        await reloadSessionSnapshot(requestEpoch, sessionId);
        revealMapOnMobile();
        return;
      }
      if (!Array.isArray(result.crossword) || result.player.state === "won") {
        await reloadSessionSnapshot(requestEpoch, sessionId);
      }
      showMessage(t("route_confirmed"), "success");
      // The crossword lives on the map: bring it into the phone viewport so
      // the playing-state bubble hovers over the map, not over the sidebar.
      revealMapOnMobile();
    } catch (error) {
      if (requestEpoch === state.epoch) {
        if (!applyErrorProjection(error, requestEpoch, sessionId)) {
          void reloadSessionSnapshot(requestEpoch, sessionId).catch(() => {});
          return;
        }
        if (error.code === "route_already_solved") {
          state.selectedRouteIds = [];
          state.selectedCityIds = initialSelectedCityIds(
            snapshot.player?.state,
            snapshot.player?.source_city_id,
          );
          storageRemove(`railway:draft-route:${sessionId}`);
          renderPlayer();
        }
        showMessage(error.message);
      }
    } finally {
      el.crosswordLoading.hidden = true;
      if (requestEpoch === state.epoch) {
        state.busy = false;
        updateRouteControls();
      }
    }
  }

  async function reloadSessionSnapshot(requestEpoch, sessionId) {
    const result = await apiRequest("/game/routes/");
    if (requestEpoch !== state.epoch || String(result.session?.id) !== String(sessionId)) return;
    state.cities = result.cities || state.cities;
    state.routes = result.routes || state.routes;
    applySnapshot(result, requestEpoch, { live: false });
    if (["playing", "finishing"].includes(snapshot.player?.state)) startSyncPolling();
  }

  async function submitGuess(event) {
    event.preventDefault();
    const placement = snapshot.crossword.find((item) => item.placement_id === state.activePlacementId);
    const sessionId = snapshot.session?.id;
    if (!placement || !sessionId || state.busy || snapshot.player?.state !== "playing") return;
    const requestEpoch = state.epoch;
    state.busy = true;
    el.submitGuess.textContent = t("checking");
    renderActivePlacement();
    try {
      const result = await apiRequest("/game/guess/", {
        method: "POST",
        body: JSON.stringify({ session_id: sessionId, placement_id: placement.placement_id, answer: el.answer.value }),
      });
      if (requestEpoch !== state.epoch || String(result.session?.id) !== String(sessionId)) return;
      if (result.guess?.revealed_word) {
        const revealPlacement = (item) => item.placement_id === placement.placement_id
          ? {
            ...item,
            is_guessed: true,
            guessed_by_me: result.guess.result === "correct",
            word_text: result.guess.revealed_word,
          }
          : item;
        if (Array.isArray(result.crossword)) {
          result.crossword = result.crossword.map(revealPlacement);
        } else {
          result.crossword = snapshot.crossword.map(revealPlacement);
        }
      }
      if (!applySnapshot(result, requestEpoch)) {
        await reloadSessionSnapshot(requestEpoch, sessionId);
        return;
      }
      if (result.guess?.result === "incorrect") {
        setFeedback(el.wordFeedback, t("incorrect"), "error");
      } else if (result.guess?.revealed_word) {
        const current = snapshot.crossword.find((item) => item.placement_id === placement.placement_id);
        if (current) {
          current.is_guessed = true;
          current.guessed_by_me = result.guess.result === "correct";
          current.word_text = result.guess.revealed_word;
        }
        drawMap();
        rememberSolvedSegments(true);
        updateSessionSummary();
        if (el.miniDialog?.open) renderMiniCrossword();
        setFeedback(el.wordFeedback, `${t("answer")}: ${result.guess.revealed_word}`, "success");
        if (result.guess.result === "already_solved") {
          showMessage(t("already_solved"), "success");
        } else if (result.player?.state !== "won") {
          const gross = Math.max(0, Number(result.guess.points_awarded) || 0);
          const spent = Math.max(0, Number(result.guess.hint_points_spent) || 0);
          showScoreReward(gross - spent);
        }
      }
      if (["correct", "already_solved"].includes(result.guess?.result)) {
        state.activePlacementId = null;
        if (el.wordDialog.open) el.wordDialog.close();
      }
      if (["won", "finishing"].includes(result.player?.state)) {
        await reloadSessionSnapshot(requestEpoch, sessionId);
        if (result.player.state === "finishing") startSyncPolling();
      }
    } catch (error) {
      // Same staleness guard as hints: a rejection that arrives after the game
      // left "playing" belongs to a finished round and must not re-render the
      // page over the victory animation.
      const staleResponse = snapshot.player?.state !== "playing";
      if (requestEpoch === state.epoch && !staleResponse) {
        if (!applyErrorProjection(error, requestEpoch, sessionId)) {
          void reloadSessionSnapshot(requestEpoch, sessionId).catch(() => {});
          return;
        }
        setFeedback(el.wordFeedback, error.message, "error");
      }
    } finally {
      if (requestEpoch === state.epoch) {
        state.busy = false;
        el.submitGuess.textContent = t("submit_guess");
        renderActivePlacement();
      }
    }
  }

  async function requestHint(hintType) {
    const placement = snapshot.crossword.find((item) => item.placement_id === state.activePlacementId);
    const sessionId = snapshot.session?.id;
    if (!placement || !sessionId || state.busy || snapshot.player?.state !== "playing") return;
    state.busy = true;
    const requestEpoch = state.epoch;
    renderActivePlacement();
    try {
      const result = await apiRequest("/game/hint/", {
        method: "POST",
        body: JSON.stringify({ session_id: sessionId, placement_id: placement.placement_id, hint_type: hintType }),
      });
      if (requestEpoch !== state.epoch || String(result.session?.id) !== String(sessionId)) return;
      if (!applySnapshot(result, requestEpoch)) {
        await reloadSessionSnapshot(requestEpoch, sessionId);
        return;
      }
      const current = snapshot.crossword.find((item) => item.placement_id === placement.placement_id);
      if (result.hint?.hint_type !== "unknown" && current) {
        current.hint_types_used = [...new Set([...(current.hint_types_used || []), result.hint.hint_type])];
        const hints = current.hints || [];
        const existing = hints.find((hint) => hint.hint_type === result.hint.hint_type);
        if (existing) existing.value = result.hint.value.toLocaleUpperCase(locale);
        else hints.push({
          hint_type: result.hint.hint_type,
          value: result.hint.value.toLocaleUpperCase(locale),
        });
        current.hints = hints;
        if (el.miniDialog?.open) renderMiniCrossword();
        const charged = Math.max(0, Number(result.hint.points_charged) || 0);
        setFeedback(el.hintFeedback, charged
          ? `${t("deducted")}: ${numberFormat.format(charged)}`
          : t("hint_received"), "success");
      } else {
        setFeedback(el.hintFeedback, t("hint_unavailable"), "error");
      }
    } catch (error) {
      // The game may have ended while the request was in flight (the winning
      // guess landed first): a late rejection is stale by definition, so drop
      // it instead of re-rendering over the victory celebration.
      const staleResponse = snapshot.player?.state !== "playing";
      if (requestEpoch === state.epoch && !staleResponse) {
        if (error.code === "insufficient_points") {
          setFeedback(el.hintFeedback, error.message, "error");
          return;
        }
        setFeedback(el.hintFeedback, error.message, "error");
        if (!applyErrorProjection(error, requestEpoch, sessionId)) {
          void reloadSessionSnapshot(requestEpoch, sessionId).catch(() => {});
        }
      }
    } finally {
      if (requestEpoch === state.epoch) {
        state.busy = false;
        renderActivePlacement();
      }
    }
  }

  async function surrender() {
    const sessionId = snapshot.session?.id;
    if (!sessionId || state.busy || !["selecting_route", "playing"].includes(snapshot.player?.state)) return;
    const requestEpoch = state.epoch;
    const operation = operationKey("surrender", sessionId);
    state.busy = true;
    clearMessage();
    updateRouteControls();
    try {
      const result = await apiRequest("/game/surrender/", {
        method: "POST",
        headers: { "Idempotency-Key": operation.key },
        body: JSON.stringify({ session_id: sessionId }),
      });
      if (requestEpoch !== state.epoch) return;
      if (result.session && result.player) {
        storageRemove(operation.storageKey);
        if (!applySnapshot(result, requestEpoch)) {
          await reloadSessionSnapshot(requestEpoch, sessionId);
          return;
        }
        if (result.player.state === "won") await reloadSessionSnapshot(requestEpoch, sessionId);
      } else if (String(result.surrender?.session_id) === String(sessionId)
        && result.surrender.result === "surrendered") {
        storageRemove(operation.storageKey);
        state.busy = false;
        state.epoch += 1;
        resetLocalSession();
        stopSyncPolling();
        showMessage(t("surrendered"), "success");
        void refreshStats();
      } else {
        throw new Error(t("error_response"));
      }
    } catch (error) {
      if (requestEpoch === state.epoch) {
        if (!applyErrorProjection(error, requestEpoch, sessionId)) {
          void reloadSessionSnapshot(requestEpoch, sessionId).catch(() => {});
          return;
        }
        showMessage(error.message);
        if (error.code === "victory_finishing") startSyncPolling();
      }
    } finally {
      if (requestEpoch === state.epoch) {
        state.busy = false;
        updateRouteControls();
      }
    }
  }

  async function refreshStats() {
    const requestEpoch = state.epoch;
    try {
      const stats = await apiRequest("/game/stats/");
      if (requestEpoch === state.epoch) formatLeaderboardStats(stats);
    } catch {
      // Leaderboard updates do not affect the current session snapshot.
    }
  }

  function initMapPanning() {
    el.mapScroll.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || (!event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      panState = {
        x: event.clientX, y: event.clientY,
        left: el.mapScroll.scrollLeft, top: el.mapScroll.scrollTop,
      };
      el.mapScroll.classList.add("is-panning");
    });
    window.addEventListener("mousemove", (event) => {
      if (!panState) return;
      el.mapScroll.scrollLeft = panState.left - (event.clientX - panState.x);
      el.mapScroll.scrollTop = panState.top - (event.clientY - panState.y);
    });
    window.addEventListener("mouseup", () => {
      panState = null;
      el.mapScroll.classList.remove("is-panning");
    });
    window.addEventListener("keydown", (event) => {
      if (event.key === "Control" || event.key === "Meta") el.mapScroll.classList.add("can-pan");
    });
    window.addEventListener("keyup", (event) => {
      if (event.key === "Control" || event.key === "Meta") el.mapScroll.classList.remove("can-pan");
    });
  }

  // Golden "+N points" reward: pops out of the answer button, rises and melts,
  // with a short score chime. The badge outlives the closing word dialog.
  function showScoreReward(points) {
    if (!points) return;
    const anchor = el.submitGuess?.getBoundingClientRect();
    const x = anchor ? anchor.left + anchor.width / 2 : window.innerWidth / 2;
    const y = anchor ? anchor.top : window.innerHeight / 2;
    const badge = document.createElement("div");
    badge.className = "reward-badge";
    badge.textContent = points >= 0
      ? `+${numberFormat.format(points)}`
      : `−${numberFormat.format(-points)}`;
    badge.style.left = `${x}px`;
    badge.style.top = `${y - 12}px`;
    // Native showModal() dialogs render in the top layer above every page
    // z-index, so when the guess came from the mini-crossword dialog the
    // badge must live inside it to stay visible.
    const host = el.miniDialog?.open ? el.miniDialog : document.body;
    host.append(badge);
    badge.addEventListener("animationend", () => badge.remove(), { once: true });
    // Closing the mini dialog mid-animation destroys the CSS animation, so
    // animationend never fires and the badge would survive hidden inside the
    // reused dialog — then replay its animation when the dialog reopens.
    // The timeout fallback removes it regardless (remove is idempotent).
    window.setTimeout(() => badge.remove(), 2000);
    if (el.scoresAudio) {
      el.scoresAudio.currentTime = 0;
      const play = el.scoresAudio.play();
      if (play?.catch) play.catch(() => {});
    }
  }

  el.mapScale.addEventListener("change", (event) => {
    if (event.target.name === "map-scale") applyMapScale();
  });
  el.overlay.addEventListener("click", handleMapClick);
  el.overlay.addEventListener("keydown", (event) => {
    if ((event.key === "Enter" || event.key === " ") && event.target.matches("[data-placement-id]")) {
      event.preventDefault();
      openPlacementDialog(event.target.getAttribute("data-placement-id"));
    }
  });
  el.miniGrid?.addEventListener("click", (event) => {
    const cell = event.target.closest("[data-mini-placement-id]");
    if (cell) openPlacementDialog(cell.dataset.miniPlacementId);
  });
  el.miniClose?.addEventListener("click", () => el.miniDialog.close());
  el.miniDialog?.addEventListener("close", () => {
    // A reward badge caught mid-animation inside the dialog would otherwise
    // sit hidden here and replay when the dialog is reopened for the next city.
    el.miniDialog.querySelectorAll(".reward-badge").forEach((badge) => badge.remove());
    // Resume the segment trains (and the deferred victory) hidden behind the modal.
    playNextSolvedSegmentTrain();
  });
  el.join.addEventListener("click", joinGame);
  el.surrender.addEventListener("click", surrender);
  el.confirm.addEventListener("click", confirmRoute);
  el.autoRoute.addEventListener("click", autoRoute);
  el.guessForm.addEventListener("submit", submitGuess);
  el.firstHint.addEventListener("click", () => requestHint("first_letter"));
  el.lastHint.addEventListener("click", () => requestHint("last_letter"));
  el.closeDialog.addEventListener("click", () => el.wordDialog.close());
  el.wordDialog.addEventListener("close", () => {
    if (wordDialogDrag && el.moveWordDialog.hasPointerCapture(wordDialogDrag.pointerId)) {
      el.moveWordDialog.releasePointerCapture(wordDialogDrag.pointerId);
    }
    wordDialogDrag = null;
    wordDialogOffsetX = 0;
    el.wordDialog.style.transform = "";
  });
  el.wordDialog.addEventListener("click", (event) => {
    if (event.target === el.wordDialog) el.wordDialog.close();
  });
  window.addEventListener("resize", applyMapScale);
  // Crossing the 900px boundary swaps the visible zoom-step set: snap a
  // stranded checked radio to the closest visible step, then re-apply (the
  // ×0.85 small-screen helper flips sides of the same boundary).
  const scaleMobileMedia = window.matchMedia("(max-width: 900px)");
  scaleMobileMedia.addEventListener?.("change", () => {
    snapMapScaleToVisible();
    applyMapScale();
  });

  initMapPanning();
  applyMapScale();
  loadGame();
})();
