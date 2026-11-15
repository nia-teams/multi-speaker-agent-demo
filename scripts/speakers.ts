const round = (v: number, digits = 1) => Math.round(v * 10 ** digits) / 10 ** digits;
function dotEmb(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) sum += a[i] * b[i];
  return sum;
}


// Cosine thresholds calibrated for normalized 512-dimensional ERes2Net embeddings.
const NON_VERBAL_EXCLAIM_WORDS = new Set(["咳", "咳咳", "嗯", "哼", "啊", "哦", "噢", "呃", "唉", "哎", "哈", "哈哈", "耶", "呀", "啧", "嘘", "喂"]);
function isNonVerbalOrExclaim(text: string, duration: number) {
  const clean = (text || "").replace(/[ .,!?。，！？、…—\-~～]/g, "");
  return !clean || (duration < 1.35 && (NON_VERBAL_EXCLAIM_WORDS.has(clean) || clean.length <= 1));
}
export interface RegisteredSeat {
  speaker_id: string; label: string; emb: Float32Array | null;
  utterance_count: number;
}
function blendEmbedding(previous: Float32Array, current: Float32Array) {
  const mixed = current.map((value, i) => 0.82 * previous[i] + 0.18 * value);
  const normSquare = mixed.reduce((sum, value) => sum + value * value, 0);
  const norm = Math.sqrt(normSquare) + 1e-8;
  return mixed.map(value => value / norm);
}
export function assignCloudSpeaker(emb: Float32Array | null, duration: number, seats: RegisteredSeat[], maxSpeakers = 2, text = "") {
  const cap = Math.min(6, Math.max(1, maxSpeakers));
  const exclaim = isNonVerbalOrExclaim(text, duration);
  const createSeat = () => {
    const letter = String.fromCharCode(65 + Math.min(5, seats.length));
    const seat: RegisteredSeat = {
      speaker_id: `SPK_${letter}`, label: `人 ${letter}`,
      emb: !exclaim && duration >= 0.75 ? emb : null, utterance_count: 1,
    };
    seats.push(seat); return { seat, vSim: seat.emb ? 1 : null };
  };
  if (!seats.length) return createSeat();
  const sims = seats.map(seat => emb && seat.emb ? dotEmb(emb, seat.emb) : null);
  const valid = sims.flatMap((sim, i) => sim === null ? [] : [{ index: i, sim }]);
  const maxSim = valid.length ? Math.max(...valid.map(pair => pair.sim)) : null;
  if (seats.length < cap && !exclaim && duration >= 0.8 && emb && maxSim !== null && maxSim < (seats.length === 1 ? 0.68 : 0.52)) return createSeat();
  const uninitialized = seats.findIndex(seat => !seat.emb);
  const chosen = valid.length ? valid.reduce((a, b) => b.sim > a.sim ? b : a).index : (uninitialized >= 0 ? uninitialized : 0);
  const seat = seats[chosen]; seat.utterance_count++;
  let sim = sims[chosen];
  if (!exclaim && duration >= 0.75 && emb) {
    if (!seat.emb) { seat.emb = emb; sim = 1; }
    else if (sim !== null && sim >= 0.72) seat.emb = blendEmbedding(seat.emb, emb);
  }
  return { seat, vSim: sim === null ? null : round(sim, 3) };
}
