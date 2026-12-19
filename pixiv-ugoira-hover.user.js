// ==UserScript==
// @name         Pixiv Ugoira Hover Preview
// @namespace    local.pixiv-ugoira-hover
// @version      1.1.0
// @description  Hover a ugoira thumbnail on Pixiv to play its animation (Z saves the original as lossless WebP). Only handles ugoira; use Imagus for other images.
// @match        https://www.pixiv.net/*
// @run-at       document-idle
// @grant        GM_getResourceText
// @grant        GM_getResourceURL
// @resource     webpGlue https://raw.githubusercontent.com/blackicemudra/pixiv-ugoira-hover/0d7c0513e2f4941614539e1e7431a019d260e6cc/webp/webp_enc.js
// @resource     webpWasm https://raw.githubusercontent.com/blackicemudra/pixiv-ugoira-hover/0d7c0513e2f4941614539e1e7431a019d260e6cc/webp/webp_enc.wasm
// @noframes
// ==/UserScript==

(() => {
  "use strict";

  const HOVER_DELAY = 500;
  const CACHE_LIMIT = 6;
  const ARTWORK_PATH = /^\/(?:[a-z]{2}\/)?artworks\/(\d+)\/?$/;
  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const LOCAL_SIG = 0x04034b50;

  const cache = new Map();
  let hoverLink = null;
  let hoverTimer = 0;
  let showToken = 0;
  let pointerX = 0;
  let pointerY = 0;
  let overlay = null;
  let canvas = null;
  let ctx = null;
  let playTimer = 0;
  let images = null;
  let currentData = null;
  let currentIllustId = null;
  let statusEl = null;
  let saving = false;
  let encoderPromise = null;

  function getArtworkId(link) {
    if (!link || link.origin !== location.origin) {
      return null;
    }
    if (link.pathname === "/member_illust.php") {
      const id = new URLSearchParams(link.search).get("illust_id");
      return id !== null && /^\d+$/.test(id) ? id : null;
    }
    return link.pathname.match(ARTWORK_PATH)?.[1] ?? null;
  }

  function isUgoiraThumbnail(link, illustId) {
    const card = link.querySelector("img")
      ? null
      : link.closest("li") ?? link.parentElement?.parentElement;
    const thumbnail =
      (card &&
        Array.from(card.querySelectorAll("a[href]")).find(
          (candidate) =>
            getArtworkId(candidate) === illustId && candidate.querySelector("img")
        )) ||
      link;
    if (thumbnail.classList.contains("ugoku-illust")) {
      return true;
    }
    const holder = thumbnail.querySelector(":scope > div");
    return !!holder && !!holder.querySelector('svg, pixiv-icon[name="24/Play"]');
  }

  function readZipEntries(buffer) {
    const view = new DataView(buffer);
    let eocd = -1;
    const min = Math.max(0, buffer.byteLength - 65557);
    for (let i = buffer.byteLength - 22; i >= min; i--) {
      if (view.getUint32(i, true) === EOCD_SIG) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) {
      throw new Error("ZIP end of central directory not found");
    }
    const count = view.getUint16(eocd + 10, true);
    let pos = view.getUint32(eocd + 16, true);
    const entries = new Map();
    for (let i = 0; i < count; i++) {
      if (view.getUint32(pos, true) !== CD_SIG) {
        throw new Error("Invalid ZIP central directory");
      }
      const method = view.getUint16(pos + 10, true);
      const size = view.getUint32(pos + 24, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const localOffset = view.getUint32(pos + 42, true);
      const name = new TextDecoder().decode(
        new Uint8Array(buffer, pos + 46, nameLen)
      );
      pos += 46 + nameLen + extraLen + commentLen;
      if (method !== 0) {
        throw new Error("Unsupported ZIP compression method: " + method);
      }
      entries.set(name, { offset: localOffset, size });
    }
    return entries;
  }

  function readZipEntry(buffer, entry) {
    const view = new DataView(buffer);
    if (view.getUint32(entry.offset, true) !== LOCAL_SIG) {
      throw new Error("Invalid ZIP local header");
    }
    const nameLen = view.getUint16(entry.offset + 26, true);
    const extraLen = view.getUint16(entry.offset + 28, true);
    const start = entry.offset + 30 + nameLen + extraLen;
    return new Uint8Array(buffer, start, entry.size).slice();
  }

  function findUgoiraLinkAt(x, y) {
    for (const element of document.elementsFromPoint(x, y)) {
      const link = element.closest?.("a[href]");
      const illustId = getArtworkId(link);
      if (illustId && isUgoiraThumbnail(link, illustId)) {
        return { link, illustId };
      }
    }
    return null;
  }

  function loadUgoira(illustId) {
    if (cache.has(illustId)) {
      const cached = cache.get(illustId);
      cache.delete(illustId);
      cache.set(illustId, cached);
      return cached;
    }
    const promise = (async () => {
      const metaRes = await fetch(
        `/ajax/illust/${illustId}/ugoira_meta`,
        { credentials: "same-origin" }
      );
      if (!metaRes.ok) {
        throw new Error("ugoira_meta HTTP " + metaRes.status);
      }
      const json = await metaRes.json();
      if (!json || json.error || !json.body) {
        throw new Error("ugoira_meta error");
      }
      const body = json.body;
      const zipRes = await fetch(body.src, { credentials: "omit" });
      if (!zipRes.ok) {
        throw new Error("ugoira zip HTTP " + zipRes.status);
      }
      const buffer = await zipRes.arrayBuffer();
      return {
        mime: body.mime_type || "image/jpeg",
        frames: body.frames,
        src: body.src,
        originalSrc: body.originalSrc || body.src,
        buffer,
        entries: readZipEntries(buffer),
      };
    })();
    cache.set(illustId, promise);
    while (cache.size > CACHE_LIMIT) {
      cache.delete(cache.keys().next().value);
    }
    promise.catch(() => {
      if (cache.get(illustId) === promise) {
        cache.delete(illustId);
      }
    });
    return promise;
  }

  async function decodeFrames(data) {
    const result = [];
    for (const frame of data.frames) {
      const entry = data.entries.get(frame.file);
      if (!entry) {
        throw new Error("Missing ugoira frame: " + frame.file);
      }
      const bytes = readZipEntry(data.buffer, entry);
      const url = URL.createObjectURL(new Blob([bytes], { type: data.mime }));
      try {
        const image = new Image();
        image.decoding = "async";
        await new Promise((resolve, reject) => {
          image.onload = resolve;
          image.onerror = () => reject(new Error("Frame load failed"));
          image.src = url;
        });
        result.push(image);
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    return result;
  }

  const WEBP_LOSSLESS_OPTIONS = {
    quality: 75,
    target_size: 0,
    target_PSNR: 0,
    method: 4,
    sns_strength: 50,
    filter_strength: 60,
    filter_sharpness: 0,
    filter_type: 1,
    partitions: 0,
    segments: 4,
    pass: 1,
    show_compressed: 0,
    preprocessing: 0,
    autofilter: 0,
    partition_limit: 0,
    alpha_compression: 1,
    alpha_filtering: 1,
    alpha_quality: 100,
    lossless: 1,
    exact: 1,
    image_hint: 0,
    emulate_jpeg_size: 0,
    thread_level: 0,
    low_memory: 0,
    near_lossless: 100,
    use_delta_palette: 0,
    use_sharp_yuv: 0,
  };

  function getWebpEncoder() {
    if (!encoderPromise) {
      encoderPromise = (async () => {
        const factory = new Function(GM_getResourceText("webpGlue"))();
        const wasmUrl = GM_getResourceURL("webpWasm");
        const wasmBytes = await (await fetch(wasmUrl)).arrayBuffer();
        const wasmModule = await WebAssembly.compile(wasmBytes);
        return await factory({
          noInitialRun: true,
          instantiateWasm(imports, callback) {
            const instance = new WebAssembly.Instance(wasmModule, imports);
            callback(instance);
            return instance.exports;
          },
        });
      })().catch((error) => {
        encoderPromise = null;
        throw error;
      });
    }
    return encoderPromise;
  }

  function makeWebpChunk(type, payload) {
    const out = new Uint8Array(8 + payload.length + (payload.length & 1));
    for (let i = 0; i < 4; i++) {
      out[i] = type.charCodeAt(i);
    }
    new DataView(out.buffer).setUint32(4, payload.length, true);
    out.set(payload, 8);
    return out;
  }

  function writeU24(bytes, offset, value) {
    bytes[offset] = value & 255;
    bytes[offset + 1] = (value >> 8) & 255;
    bytes[offset + 2] = (value >> 16) & 255;
  }

  function getWebpFrameChunks(webp) {
    const view = new DataView(webp.buffer, webp.byteOffset, webp.byteLength);
    let pos = 12;
    const chunks = [];
    while (pos + 8 <= webp.length) {
      const type = String.fromCharCode(
        webp[pos],
        webp[pos + 1],
        webp[pos + 2],
        webp[pos + 3]
      );
      const size = view.getUint32(pos + 4, true);
      if (type === "VP8X") {
        if (webp[pos + 8] & 0x10) {
          chunks.alpha = true;
        }
      } else {
        chunks.push({ type, payload: webp.subarray(pos + 8, pos + 8 + size) });
      }
      pos += 8 + size + (size & 1);
    }
    return chunks;
  }

  function buildAnimatedWebp(width, height, frameWebps, frames) {
    const parts = [];
    const frameChunks = frameWebps.map(getWebpFrameChunks);
    const vp8x = new Uint8Array(10);
    vp8x[0] = frameChunks.some((chunks) => chunks.alpha) ? 0x12 : 0x02;
    writeU24(vp8x, 4, width - 1);
    writeU24(vp8x, 7, height - 1);
    const anim = new Uint8Array(6);
    new DataView(anim.buffer).setUint16(4, 0, true);
    parts.push(makeWebpChunk("VP8X", vp8x));
    parts.push(makeWebpChunk("ANIM", anim));
    for (let i = 0; i < frameWebps.length; i++) {
      const chunks = frameChunks[i];
      const inner = chunks.map((chunk) => makeWebpChunk(chunk.type, chunk.payload));
      const innerSize = inner.reduce((sum, chunk) => sum + chunk.length, 0);
      const payload = new Uint8Array(16 + innerSize);
      writeU24(payload, 6, width - 1);
      writeU24(payload, 9, height - 1);
      writeU24(payload, 12, Math.max(0, Math.round(Number(frames[i].delay) || 0)));
      payload[15] = 0x02;
      let offset = 16;
      for (const chunk of inner) {
        payload.set(chunk, offset);
        offset += chunk.length;
      }
      parts.push(makeWebpChunk("ANMF", payload));
    }
    let total = 12;
    for (const part of parts) {
      total += part.length;
    }
    const out = new Uint8Array(total);
    out.set([82, 73, 70, 70], 0);
    new DataView(out.buffer).setUint32(4, total - 8, true);
    out.set([87, 69, 66, 80], 8);
    let pos = 12;
    for (const part of parts) {
      out.set(part, pos);
      pos += part.length;
    }
    return out;
  }

  function setStatus(text) {
    if (!statusEl) {
      return;
    }
    statusEl.textContent = text;
    statusEl.style.display = text ? "block" : "none";
  }

  async function saveUgoiraWebp(illustId, data, previewImages) {
    if (saving) {
      return;
    }
    saving = true;
    setStatus("WebP保存中… 準備中");
    try {
      let framesData = data;
      let saveImages = previewImages;
      if (data.originalSrc && data.originalSrc !== data.src) {
        const res = await fetch(data.originalSrc, { credentials: "omit" });
        if (!res.ok) {
          throw new Error("original ZIP HTTP " + res.status);
        }
        const buffer = await res.arrayBuffer();
        framesData = {
          mime: data.mime,
          frames: data.frames,
          buffer,
          entries: readZipEntries(buffer),
        };
        saveImages = await decodeFrames(framesData);
      }
      const encoder = await getWebpEncoder();
      const first = saveImages[0];
      const width = first.naturalWidth;
      const height = first.naturalHeight;
      const encodeCanvas = document.createElement("canvas");
      encodeCanvas.width = width;
      encodeCanvas.height = height;
      const ectx = encodeCanvas.getContext("2d", { willReadFrequently: true });
      const frameWebps = [];
      for (let i = 0; i < saveImages.length; i++) {
        setStatus("WebP保存中… " + (i + 1) + "/" + saveImages.length);
        await new Promise((resolve) => setTimeout(resolve, 0));
        ectx.drawImage(saveImages[i], 0, 0);
        const imageData = ectx.getImageData(0, 0, width, height);
        const encoded = encoder.encode(
          imageData.data,
          width,
          height,
          WEBP_LOSSLESS_OPTIONS
        );
        if (!encoded) {
          throw new Error("WebP encode failed");
        }
        frameWebps.push(Uint8Array.from(encoded));
      }
      setStatus("WebPを書き出し中…");
      await new Promise((resolve) => setTimeout(resolve, 0));
      const webp = buildAnimatedWebp(width, height, frameWebps, framesData.frames);
      const blob = new Blob([webp], { type: "image/webp" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "pixiv_" + illustId + ".webp";
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      setStatus("WebPを保存しました");
      window.setTimeout(() => {
        if (!saving) {
          setStatus("");
        }
      }, 1800);
    } catch (error) {
      console.error("Pixiv ugoira WebP save:", error);
      setStatus("WebP保存に失敗: " + (error && error.message ? error.message : error));
      window.setTimeout(() => {
        if (!saving) {
          setStatus("");
        }
      }, 5000);
    } finally {
      saving = false;
    }
  }

  function ensureOverlay() {
    if (overlay) {
      return;
    }
    overlay = document.createElement("div");
    overlay.id = "pixiv-ugoira-hover-preview";
    Object.assign(overlay.style, {
      position: "fixed",
      zIndex: "2147483647",
      pointerEvents: "none",
      display: "none",
      border: "2px solid #6495ed",
      borderRadius: "20px",
      boxShadow: "0 4px 24px rgba(0, 0, 0, 0.5)",
      overflow: "hidden",
      lineHeight: "0",
      background: "#000",
    });
    canvas = document.createElement("canvas");
    canvas.style.display = "block";
    overlay.appendChild(canvas);
    statusEl = document.createElement("div");
    Object.assign(statusEl.style, {
      position: "absolute",
      left: "8px",
      top: "8px",
      display: "none",
      padding: "2px 6px",
      borderRadius: "4px",
      background: "rgba(0, 0, 0, 0.75)",
      color: "#fff",
      font: "12px/1.4 sans-serif",
      whiteSpace: "nowrap",
    });
    overlay.appendChild(statusEl);
    document.documentElement.appendChild(overlay);
    ctx = canvas.getContext("2d");
  }

  function positionOverlay() {
    if (!overlay || overlay.style.display === "none") {
      return;
    }
    const gap = 20;
    const width = overlay.offsetWidth;
    const height = overlay.offsetHeight;
    let left = pointerX + gap;
    let top = pointerY + gap;
    if (left + width > window.innerWidth - 8) {
      left = pointerX - width - gap;
    }
    if (top + height > window.innerHeight - 8) {
      top = pointerY - height - gap;
    }
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    top = Math.max(8, Math.min(top, window.innerHeight - height - 8));
    overlay.style.left = Math.round(left) + "px";
    overlay.style.top = Math.round(top) + "px";
  }

  function stopPlayback() {
    if (playTimer) {
      clearTimeout(playTimer);
      playTimer = 0;
    }
    images = null;
    currentData = null;
    currentIllustId = null;
    if (overlay) {
      overlay.style.display = "none";
    }
    if (canvas && ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }

  function clearHover() {
    hoverLink = null;
    if (hoverTimer) {
      clearTimeout(hoverTimer);
      hoverTimer = 0;
    }
    showToken++;
    stopPlayback();
  }

  async function showPreview(link, illustId, token) {
    let data;
    try {
      data = await loadUgoira(illustId);
    } catch (e) {
      console.warn("Pixiv ugoira hover preview:", e);
      return;
    }
    if (showToken !== token || hoverLink !== link) {
      return;
    }
    let decoded;
    try {
      decoded = await decodeFrames(data);
    } catch (e) {
      console.warn("Pixiv ugoira hover preview:", e);
      return;
    }
    if (showToken !== token || hoverLink !== link) {
      return;
    }
    ensureOverlay();
    stopPlayback();
    images = decoded;
    currentData = data;
    currentIllustId = illustId;
    const frames = data.frames;
    const first = images[0];
    const width = first.naturalWidth;
    const height = first.naturalHeight;
    canvas.width = width;
    canvas.height = height;
    const scale = Math.min(
      1,
      (window.innerWidth * 0.8) / width,
      (window.innerHeight * 0.8) / height
    );
    canvas.style.width = Math.round(width * scale) + "px";
    canvas.style.height = Math.round(height * scale) + "px";
    overlay.style.display = "block";
    positionOverlay();

    let current = 0;
    const draw = () => {
      ctx.drawImage(images[current], 0, 0);
    };
    const schedule = () => {
      playTimer = window.setTimeout(() => {
        if (!images) {
          return;
        }
        current = (current + 1) % frames.length;
        draw();
        schedule();
      }, frames[current].delay || 100);
    };
    draw();
    schedule();
  }

  document.addEventListener(
    "mousemove",
    (event) => {
      pointerX = event.clientX;
      pointerY = event.clientY;
      const target = findUgoiraLinkAt(event.clientX, event.clientY);
      if (!target) {
        if (hoverLink) {
          clearHover();
        }
        return;
      }
      const { link, illustId } = target;
      if (link === hoverLink) {
        positionOverlay();
        return;
      }
      clearHover();
      hoverLink = link;
      const token = showToken;
      hoverTimer = window.setTimeout(() => {
        hoverTimer = 0;
        showPreview(link, illustId, token);
      }, HOVER_DELAY);
    },
    { passive: true }
  );

  document.addEventListener("keydown", (event) => {
    if (
      event.code !== "KeyZ" ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.repeat ||
      !images ||
      !currentData ||
      !overlay ||
      overlay.style.display === "none"
    ) {
      return;
    }
    const target = event.target;
    if (
      target instanceof Element &&
      (target.closest("input, textarea, select, [contenteditable]") ||
        target.isContentEditable)
    ) {
      return;
    }
    event.preventDefault();
    saveUgoiraWebp(currentIllustId, currentData, images);
  }, true);

  document.addEventListener("mouseleave", clearHover);
  window.addEventListener("blur", clearHover);
})();
