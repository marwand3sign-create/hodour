import { describe, it, expect, vi } from 'vitest'

// The recognition network isn't needed for the decision logic.
vi.mock('@vladmandic/face-api', () => ({ nets: {}, TinyFaceDetectorOptions: class {} }))

const { classify, rank, lookalikeIndex, decideAfterHold, hasLookalike } = await import('./faceId')

// 128-d descriptors built from a direction + offset so distances are exact.
const DIM = 128
const vec = (fill) => Array.from({ length: DIM }, (_, i) => fill(i))
const base = vec(() => 0)
// A point at distance `d` from `from` along axis `axis`.
const at = (from, axis, d) => from.map((x, i) => (i === axis ? x + d : x))

const A = { userId: 'a', fullName: 'أحمد', faceDescriptors: [base] }
const B = { userId: 'b', fullName: 'أخوه', faceDescriptors: [at(base, 0, 0.42)] } // relative: 0.42 from A
const C = { userId: 'c', fullName: 'غريب', faceDescriptors: [at(base, 1, 1.2)] } // stranger

describe('lookalikeIndex', () => {
  it('finds the closest other worker for each person', () => {
    const idx = lookalikeIndex([A, B, C])
    expect(idx.get('a')).toBeCloseTo(0.42)
    expect(idx.get('b')).toBeCloseTo(0.42)
    expect(idx.get('c')).toBeGreaterThan(1)
    expect(hasLookalike(idx, A)).toBe(true)
    expect(hasLookalike(idx, C)).toBe(false)
  })
})

describe('classify', () => {
  it('accepts a clear match for a worker with no lookalike', () => {
    const roster = [A, C]
    const c = classify(rank(at(base, 2, 0.43), roster), lookalikeIndex(roster))
    expect(c.kind).toBe('match')
    expect(c.person.userId).toBe('a')
  })

  it('uses the stricter bar when the worker has an enrolled relative', () => {
    const roster = [A, B, C]
    const idx = lookalikeIndex(roster)
    // 0.43 from A would be fine for a normal worker but not for one with a relative.
    const probe = at(base, 2, 0.43)
    expect(classify(rank(probe, roster), idx).kind).not.toBe('match')
    // Without the index (old behaviour) margin decides instead.
    const close = at(base, 2, 0.2)
    expect(classify(rank(close, roster), idx).kind).toBe('match')
  })

  it('never auto-matches when two relatives are about equally close', () => {
    const roster = [A, B, C]
    const between = at(base, 0, 0.21) // halfway between A and B
    expect(classify(rank(between, roster), lookalikeIndex(roster)).kind).toBe('ambiguous')
  })

  it('returns unknown for someone not enrolled and far from everyone', () => {
    const roster = [A, C]
    expect(classify(rank(at(base, 3, 0.9), roster), lookalikeIndex(roster)).kind).toBe('unknown')
  })
})

describe('decideAfterHold', () => {
  const roster = [A, B, C]
  const idx = lookalikeIndex(roster)

  it('confirms the worker when the averaged frames agree', () => {
    const frames = [at(base, 3, 0.1), at(base, 4, 0.1), at(base, 5, 0.1)]
    const d = decideAfterHold(frames, 'a', roster, idx)
    expect(d.kind).toBe('match')
    expect(d.person.userId).toBe('a')
  })

  it('asks to pick when single frames looked like A but the average is the relative', () => {
    // Frames scattered around B (the relative), one of which leaned toward A.
    const nearB = B.faceDescriptors[0]
    const frames = [at(nearB, 0, -0.25), at(nearB, 3, 0.05), at(nearB, 4, 0.05), at(nearB, 5, 0.05)]
    const d = decideAfterHold(frames, 'a', roster, idx)
    expect(d.kind).not.toBe('match')
    expect(d.candidates.map((c) => c.person.userId)).toContain('b')
  })

  it('asks to pick when nothing was captured', () => {
    expect(decideAfterHold([], 'a', roster, idx).kind).toBe('ambiguous')
  })
})

const { headPose, poseCheck, POSE_YAW_MIN, POSE_PITCH_MIN } = await import('./faceId')

// Minimal 68-point face: eyes at y=100 (x 70..90 and 110..130), mouth corners
// at y=200, nose tip (30) at (nx, ny). Only these indices are read.
function face(nx, ny) {
  const pts = Array.from({ length: 68 }, () => ({ x: 100, y: 150 }))
  for (let i = 36; i < 42; i++) pts[i] = { x: 70 + (i - 36) * 4, y: 100 }
  for (let i = 42; i < 48; i++) pts[i] = { x: 110 + (i - 42) * 4, y: 100 }
  pts[48] = { x: 80, y: 200 }
  pts[54] = { x: 120, y: 200 }
  pts[30] = { x: nx, y: ny }
  return pts
}

describe('headPose', () => {
  it('is centred for a frontal face', () => {
    const p = headPose(face(100, 150))
    expect(p.yaw).toBeCloseTo(0)
    expect(p.pitch).toBeCloseTo(0.5)
  })
  it('moves yaw negative when the nose shifts to image-left (worker turned to their right)', () => {
    expect(headPose(face(90, 150)).yaw).toBeLessThan(0)
  })
  it('moves pitch down when the nose rises toward the eyes (chin up)', () => {
    expect(headPose(face(100, 130)).pitch).toBeLessThan(0.5)
  })
})

describe('poseCheck', () => {
  const base = { yaw: 0.02, pitch: 0.55 }
  it('accepts the frontal pose and rejects a turned head as front', () => {
    expect(poseCheck('front', { yaw: 0.03, pitch: 0.5 }, null)).toBe('ok')
    expect(poseCheck('front', { yaw: 0.3, pitch: 0.5 }, null)).toBe('center')
    expect(poseCheck('front2', { yaw: 0.04, pitch: 0.57 }, base)).toBe('ok')
  })
  it('measures each turn from the worker’s own frontal pose', () => {
    expect(poseCheck('right', { yaw: base.yaw - POSE_YAW_MIN - 0.02, pitch: 0.55 }, base)).toBe('ok')
    expect(poseCheck('right', { yaw: base.yaw + 0.2, pitch: 0.55 }, base)).toBe('more') // turned the wrong way
    expect(poseCheck('left', { yaw: base.yaw + 0.2, pitch: 0.55 }, base)).toBe('ok')
    expect(poseCheck('left', { yaw: base.yaw + 0.9, pitch: 0.55 }, base)).toBe('less') // too far
    expect(poseCheck('up', { yaw: 0, pitch: base.pitch - POSE_PITCH_MIN - 0.02 }, base)).toBe('ok')
    expect(poseCheck('down', { yaw: 0, pitch: base.pitch + 0.1 }, base)).toBe('ok')
    expect(poseCheck('down', { yaw: 0, pitch: base.pitch - 0.1 }, base)).toBe('more')
  })
})
