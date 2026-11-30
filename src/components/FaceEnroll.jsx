import { useEffect, useRef, useState } from 'react'
import { X, Loader2, ScanFace, CheckCircle2, AlertTriangle, RotateCcw, ArrowRight, ArrowLeft, ArrowUp, ArrowDown } from 'lucide-react'
import { loadModels, analyzeFrame, rank, meanDescriptor, distance, compact, LOOKALIKE_WARN, MATCH_MAX, ENROLL_POSES, poseCheck } from '../lib/faceId'
import { db } from '../lib/db'
import { storage } from '../lib/storage'
import { auth } from '../lib/auth'

// Each step asks for a different head pose (front, right, left, up, down,
// front) and only captures once the landmarks show the head really is in that
// pose, so the kiosk recognises the worker from every angle they arrive at.
const STEPS = ENROLL_POSES
const SAMPLE_GAP_MS = 450
const STEADY_FRAMES = 2 // pose must hold for this many frames before capture
// If a pose still isn't detected after this long (unusual face, poor light),
// take the sample anyway rather than leave the manager stuck.
const RELAX_AFTER_MS = 10000
const POSE_ICON = { right: ArrowRight, left: ArrowLeft, up: ArrowUp, down: ArrowDown }
const MIN_FACE_PX = 90

/**
 * Manager-side face enrollment for one worker: captures one recognition
 * descriptor per guided head pose, checks they're consistent (same person), warns
 * if the face is close to someone already enrolled (lookalikes), then saves
 * them to employees.face_descriptors for the kiosk to match against.
 */
export default function FaceEnroll({ profile, name, others = [], onClose, onSaved }) {
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const samplesRef = useRef([])
  const photoRef = useRef(null)
  const lastRef = useRef(0)
  const runRef = useRef(true)
  const poseRef = useRef({ base: null, steady: 0, stepStart: 0 })

  const [phase, setPhase] = useState(profile.faceConsentAt ? 'loading' : 'consent') // consent | loading | capturing | review | saving | error
  const [agreed, setAgreed] = useState(false)
  const [hint, setHint] = useState('جارٍ تحميل نموذج التعرف على الوجه…')
  const [count, setCount] = useState(0)
  const [result, setResult] = useState(null) // { consistent, lookalikes:[{name,d}] }
  const [err, setErr] = useState('')

  useEffect(() => {
    runRef.current = true
    if (profile.faceConsentAt) start()
    return () => { runRef.current = false; stop() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function stop() {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
  }

  async function start() {
    try {
      await loadModels()
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: 640, height: 480 }, audio: false })
      streamRef.current = stream
      const v = videoRef.current
      v.srcObject = stream
      await v.play()
      samplesRef.current = []
      photoRef.current = null
      poseRef.current = { base: null, steady: 0, stepStart: 0 }
      setCount(0)
      setPhase('capturing')
      loop()
    } catch (e) {
      setErr('تعذر فتح الكاميرا أو تحميل النموذج: ' + (e.message || e))
      setPhase('error')
    }
  }

  async function loop() {
    while (runRef.current && samplesRef.current.length < STEPS.length) {
      const v = videoRef.current
      if (!v || v.readyState < 2) { await sleep(150); continue }
      let r
      try { r = await analyzeFrame(v) } catch { await sleep(200); continue }
      const n = samplesRef.current.length
      const step = STEPS[n]
      const ps = poseRef.current
      if (!ps.stepStart) ps.stepStart = Date.now()
      if (r.count === 0) { setHint('لا يظهر وجه — قرّب الوجه من الكاميرا'); ps.steady = 0 }
      else if (r.count > 1) { setHint('يجب أن يظهر شخص واحد فقط أمام الكاميرا'); ps.steady = 0 }
      else if (r.face.box.width < MIN_FACE_PX) { setHint('قرّب الوجه أكثر من الكاميرا'); ps.steady = 0 }
      else if (r.face.score < 0.7 && (step.key === 'front' || step.key === 'front2')) { setHint('حسّن الإضاءة ووجّه الوجه للكاميرا'); ps.steady = 0 }
      else {
        const verdict = poseCheck(step.key, r.face.pose, ps.base)
        const relaxed = Date.now() - ps.stepStart > RELAX_AFTER_MS
        ps.steady = verdict === 'ok' || (relaxed && verdict !== 'less') ? ps.steady + 1 : 0
        if (ps.steady >= STEADY_FRAMES && Date.now() - lastRef.current >= SAMPLE_GAP_MS) {
          if (n === 0) {
            photoRef.current = await snapshot(v)
            ps.base = r.face.pose // the worker's own frontal pose; other steps are measured from it
          }
          samplesRef.current.push(r.face.descriptor)
          lastRef.current = Date.now()
          ps.steady = 0
          ps.stepStart = Date.now()
          setCount(samplesRef.current.length)
          const next = STEPS[samplesRef.current.length]
          if (next) setHint('✓ ممتاز — ' + next.label)
          continue
        }
        setHint(verdict === 'less' ? 'ممتاز، لكن خفّف الميلان قليلًا' : verdict === 'center' ? STEPS[n].label : step.label)
      }
      await sleep(80)
    }
    if (runRef.current && samplesRef.current.length >= STEPS.length) review()
  }

  function review() {
    stop()
    const samples = samplesRef.current
    const mean = meanDescriptor(samples)
    // All samples must be the same person (guards against someone else stepping in mid-capture).
    // Turned-head samples sit further from the mean than frontal ones, hence 0.5.
    const consistent = samples.every((s) => distance(s, mean) < 0.5)
    const roster = others.filter((o) => o.userId !== profile.userId && o.faceDescriptors?.length)
    const lookalikes = rank(mean, roster)
      .filter((r) => r.d < LOOKALIKE_WARN)
      .map((r) => ({ name: r.person.fullName || r.person.name || r.person.handle, d: r.d, strong: r.d < MATCH_MAX }))
    setResult({ consistent, lookalikes })
    setPhase('review')
  }

  async function save() {
    setPhase('saving')
    try {
      const patch = { faceDescriptors: samplesRef.current.map(compact) }
      if (!profile.referencePhoto && photoRef.current) {
        try {
          const { url } = await storage.upload(photoRef.current, `face-${profile.userId}-enroll-${Date.now()}.jpg`)
          patch.referencePhoto = url
        } catch { /* photo is optional */ }
      }
      // Record that the worker's written consent was confirmed (migration 0011).
      // If that column isn't there yet, save the face data anyway.
      const consent = profile.faceConsentAt ? {} : { faceConsentAt: new Date().toISOString(), faceConsentBy: auth.getCurrentUser()?.id || null }
      try {
        await db.updateShared('employees', profile.id, { ...patch, ...consent })
      } catch (e) {
        if (!/face_consent/i.test(e.message || '')) throw e
        await db.updateShared('employees', profile.id, patch)
      }
      onSaved?.()
      onClose()
    } catch (e) {
      setErr('تعذر الحفظ: ' + (e.message || e))
      setPhase('review')
    }
  }

  function retry() {
    setResult(null)
    setErr('')
    runRef.current = true
    setPhase('loading') // re-mount the <video> before reopening the camera
    setTimeout(start, 50)
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4" onClick={onClose}>
      <div className="cn-glass rounded-3xl w-full max-w-md p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-white font-semibold">
            <ScanFace size={18} className="text-cyan-300" /> بصمة وجه: {name}
          </div>
          <button onClick={onClose} className="text-white/50 hover:text-white p-1"><X size={18} /></button>
        </div>

        {phase === 'consent' && (
          <div className="space-y-3 text-sm">
            <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-white/75 leading-relaxed space-y-1.5">
              <div className="font-semibold text-white">موافقة على استخدام البيانات الحيوية</div>
              <p>سيتم تحويل وجه الموظف إلى قيم رقمية (بصمة وجه) وتخزينها مع صورة مرجعية، ولا تُستخدم إلا لإثبات الحضور والانصراف.</p>
              <p>تُحذف هذه البيانات تلقائيًا عند حذف الموظف، وله طلب حذفها أو إعادة تسجيلها في أي وقت.</p>
            </div>
            <label className="flex items-start gap-2 text-white/85 cursor-pointer">
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} className="mt-1" />
              أؤكد أن <b>{name}</b> وافق/ت على ذلك موافقة خطية أو شفهية موثّقة.
            </label>
            <button disabled={!agreed} onClick={() => { setPhase('loading'); start() }}
              className="w-full py-2.5 rounded-xl bg-cyan-400 text-black font-semibold disabled:opacity-40">متابعة إلى التقاط الوجه</button>
          </div>
        )}

        {(phase === 'loading' || phase === 'capturing') && (
          <>
            <div className="relative rounded-2xl overflow-hidden bg-black aspect-[4/3]">
              <video ref={videoRef} playsInline muted className="w-full h-full object-cover -scale-x-100" />
              {phase === 'capturing' && STEPS[count] && POSE_ICON[STEPS[count].key] && (() => {
                const Icon = POSE_ICON[STEPS[count].key]
                // The preview is mirrored, so "your right" is the right side of the screen.
                const pos = { right: 'right-3 top-1/2 -translate-y-1/2', left: 'left-3 top-1/2 -translate-y-1/2', up: 'top-3 left-1/2 -translate-x-1/2', down: 'bottom-3 left-1/2 -translate-x-1/2' }[STEPS[count].key]
                return <div className={`absolute ${pos} rounded-full bg-cyan-400/90 text-black p-2 animate-pulse`}><Icon size={28} /></div>
              })()}
              {phase === 'capturing' && (
                <div className="absolute top-2 right-2 text-[11px] bg-black/60 text-white/80 rounded-full px-2 py-0.5 tabular-nums">{Math.min(count + 1, STEPS.length)}/{STEPS.length}</div>
              )}
              {phase === 'loading' && (
                <div className="absolute inset-0 flex items-center justify-center text-white/70"><Loader2 className="animate-spin" /></div>
              )}
            </div>
            <div className="text-center text-cyan-200 text-base font-semibold min-h-[1.5rem]">{hint}</div>
            <div className="flex gap-1.5 justify-center">
              {STEPS.map((st, i) => (
                <span key={st.key} title={st.label} className={`h-1.5 w-8 rounded-full ${i < count ? 'bg-cyan-400' : i === count ? 'bg-cyan-400/40' : 'bg-white/15'}`} />
              ))}
            </div>
          </>
        )}

        {phase === 'error' && <div className="text-red-300 text-sm">{err}</div>}

        {(phase === 'review' || phase === 'saving') && result && (
          <div className="space-y-3 text-sm">
            {result.consistent ? (
              <div className="flex items-center gap-2 text-emerald-300"><CheckCircle2 size={16} /> تم التقاط {STEPS.length} صور للوجه من زوايا مختلفة</div>
            ) : (
              <div className="flex items-start gap-2 text-red-300">
                <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                الصور غير متطابقة — ربما تحرّك شخص آخر أمام الكاميرا. أعد المحاولة.
              </div>
            )}
            {result.lookalikes.length > 0 && (
              <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 p-3 text-amber-200 space-y-1">
                <div className="flex items-center gap-2 font-semibold"><AlertTriangle size={15} /> هذا الوجه يشبه:</div>
                {result.lookalikes.map((l) => (
                  <div key={l.name}>• {l.name} {l.strong ? '— تشابه كبير جدًا، تأكد أنه ليس نفس الشخص' : ''}</div>
                ))}
                <div className="text-amber-200/70 text-xs">عند التشابه سيطلب جهاز البوابة من العامل اختيار اسمه بدل التسجيل التلقائي.</div>
              </div>
            )}
            {err && <div className="text-red-300">{err}</div>}
            <div className="flex gap-2">
              <button onClick={retry} disabled={phase === 'saving'} className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-white/10 text-white disabled:opacity-40">
                <RotateCcw size={15} /> إعادة
              </button>
              <button onClick={save} disabled={!result.consistent || phase === 'saving'} className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-cyan-400 text-black font-semibold disabled:opacity-40">
                {phase === 'saving' ? <Loader2 size={15} className="animate-spin" /> : <CheckCircle2 size={15} />} حفظ
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function snapshot(video) {
  const w = 320
  const h = Math.round((video.videoHeight / video.videoWidth) * w) || 240
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  const ctx = c.getContext('2d')
  ctx.translate(w, 0); ctx.scale(-1, 1)
  ctx.drawImage(video, 0, 0, w, h)
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.85))
}
