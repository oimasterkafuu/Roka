import { decodeRpl } from './rpl';
import { GameEngine } from './game-engine';

self.onmessage = async ({ data }) => {
  try {
    const archive = await decodeRpl(new Uint8Array(data));
    const progress = (tick) => self.postMessage({ tick, total: archive.total_turns });
    progress(0);
    const replay = await GameEngine.buildReplayFromActions(archive, progress);
    const keys = ['grid_type', 'army_cnt', 'isolated'];
    const frames = [replay.initial, ...replay.keyframes.values()];
    for (const patch of replay.patches) frames.push(patch.forward, patch.backward);
    const words = frames.reduce(
      (total, frame) => total + keys.reduce((sum, key) => sum + frame[key].length, 0),
      0,
    );
    let colorWords = 0;
    for (const { colors } of replay.vision.values()) {
      for (const changes of colors.values()) colorWords += changes.length;
    }
    const packed = new Uint32Array(words + colorWords);
    let offset = 0;
    const pack = (values) => {
      packed.set(values, offset);
      const start = offset;
      offset += values.length;
      return packed.subarray(start, offset);
    };
    for (const frame of frames)
      for (const key of keys) {
        frame[key] = pack(frame[key]);
      }
    for (const { colors } of replay.vision.values()) {
      for (const [cell, changes] of colors) colors.set(cell, pack(changes));
    }
    self.postMessage({ replay }, [packed.buffer]);
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
