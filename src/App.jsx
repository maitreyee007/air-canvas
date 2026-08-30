import { useCallback, useEffect, useRef, useState } from 'react'
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision'
import { SpeedInsights } from '@vercel/speed-insights/react'
import './App.css'

const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task'

const clamp = (value, min, max) => Math.min(Math.max(value, min), max)

const distanceBetween = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)

const isIndexRaised = (landmarks) => {
  const indexTip = landmarks[8]
  const indexPip = landmarks[6]
  const middleTip = landmarks[12]
  const middlePip = landmarks[10]
  const ringTip = landmarks[16]
  const ringPip = landmarks[14]
  const pinkyTip = landmarks[20]
  const pinkyPip = landmarks[18]

  return (
    indexTip.y < indexPip.y &&
    middleTip.y > middlePip.y &&
    ringTip.y > ringPip.y &&
    pinkyTip.y > pinkyPip.y
  )
}

const mapToNormalized = (point) => ({
  x: clamp(point.x, 0, 1),
  y: clamp(point.y, 0, 1),
})

function App() {
  const videoRef = useRef(null)
  const stageRef = useRef(null)
  const canvasRef = useRef(null)
  const animationFrameRef = useRef(0)
  const handLandmarkerRef = useRef(null)
  const streamRef = useRef(null)
  const pendingStrokeRef = useRef(null)
  const lastPointRef = useRef(null)
  const smoothedPointRef = useRef(null)
  const gestureRef = useRef('none')

  const [cameraStarted, setCameraStarted] = useState(false)
  const [isLoadingCamera, setIsLoadingCamera] = useState(false)
  const [isLoadingModel, setIsLoadingModel] = useState(true)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('Camera Ready')
  const [handDetected, setHandDetected] = useState(false)
  const [isDrawing, setIsDrawing] = useState(false)
  const [brushColor, setBrushColor] = useState('#3b82f6')
  const [brushSize, setBrushSize] = useState(7)
  const [eraserMode, setEraserMode] = useState(false)
  const [strokes, setStrokes] = useState([])
  const [redoStack, setRedoStack] = useState([])
  const [objects, setObjects] = useState([])

  const drawStroke = useCallback((ctx, stroke, width, height) => {
    if (!stroke || stroke.points.length === 0) {
      return
    }

    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.lineWidth = stroke.size
    ctx.strokeStyle = stroke.color
    ctx.globalCompositeOperation = stroke.eraser ? 'destination-out' : 'source-over'

    ctx.beginPath()
    const first = stroke.points[0]
    ctx.moveTo(first.x * width, first.y * height)

    for (let index = 1; index < stroke.points.length; index += 1) {
      const point = stroke.points[index]
      ctx.lineTo(point.x * width, point.y * height)
    }

    ctx.stroke()
    ctx.restore()
  }, [])

  const drawObject = useCallback((ctx, object, width, height) => {
    const x = object.x * width
    const y = object.y * height
    const size = object.size * Math.min(width, height)

    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(object.rotation)
    ctx.fillStyle = object.color

    if (object.type === 'circle') {
      ctx.beginPath()
      ctx.arc(0, 0, size, 0, Math.PI * 2)
      ctx.fill()
    } else if (object.type === 'square') {
      ctx.fillRect(-size, -size, size * 2, size * 2)
    } else if (object.type === 'triangle') {
      ctx.beginPath()
      ctx.moveTo(0, -size)
      ctx.lineTo(size * 0.9, size * 0.9)
      ctx.lineTo(-size * 0.9, size * 0.9)
      ctx.closePath()
      ctx.fill()
    } else {
      ctx.beginPath()
      for (let index = 0; index < 10; index += 1) {
        const angle = (Math.PI / 5) * index - Math.PI / 2
        const outerRadius = size
        const innerRadius = size * 0.5
        const px = Math.cos(angle) * (index % 2 === 0 ? outerRadius : innerRadius)
        const py = Math.sin(angle) * (index % 2 === 0 ? outerRadius : innerRadius)
        if (index === 0) {
          ctx.moveTo(px, py)
        } else {
          ctx.lineTo(px, py)
        }
      }
      ctx.closePath()
      ctx.fill()
    }

    ctx.restore()
  }, [])

  const renderCanvas = useCallback(
    (list = strokes, liveStroke = pendingStrokeRef.current, objectList = objects) => {
      const canvas = canvasRef.current
      const stage = stageRef.current
      if (!canvas || !stage) {
        return
      }

      const rect = stage.getBoundingClientRect()
      const width = rect.width || 1
      const height = rect.height || 1
      const dpr = window.devicePixelRatio || 1

      canvas.width = Math.max(1, width * dpr)
      canvas.height = Math.max(1, height * dpr)
      const ctx = canvas.getContext('2d')
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, width, height)

      list.forEach((stroke) => drawStroke(ctx, stroke, width, height))

      if (liveStroke) {
        drawStroke(ctx, liveStroke, width, height)
      }

      objectList.forEach((object) => drawObject(ctx, object, width, height))
    },
    [drawObject, drawStroke, objects, strokes],
  )

  const finalizeStroke = useCallback(() => {
    const activeStroke = pendingStrokeRef.current

    if (!activeStroke || activeStroke.points.length === 0) {
      pendingStrokeRef.current = null
      lastPointRef.current = null
      smoothedPointRef.current = null
      return
    }

    setStrokes((current) => [...current, activeStroke])
    setRedoStack([])
    pendingStrokeRef.current = null
    lastPointRef.current = null
    smoothedPointRef.current = null
  }, [])

  const stopCamera = useCallback(() => {
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current)
      animationFrameRef.current = 0
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }

    if (videoRef.current) {
      videoRef.current.srcObject = null
    }

    setCameraStarted(false)
    setHandDetected(false)
    setIsDrawing(false)
    setStatus('Camera Ready')
    pendingStrokeRef.current = null
    lastPointRef.current = null
    smoothedPointRef.current = null
    gestureRef.current = 'none'
  }, [])

  useEffect(() => {
    renderCanvas(strokes)
  }, [renderCanvas, strokes])

  useEffect(() => {
    const initializeHandLandmarker = async () => {
      try {
        const vision = await FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm',
        )

        const landmarker = await HandLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: MODEL_URL,
          },
          numHands: 1,
          runningMode: 'VIDEO',
          minHandDetectionConfidence: 0.5,
          minTrackingConfidence: 0.5,
        })

        handLandmarkerRef.current = landmarker
      } catch (loadError) {
        setError(
          'MediaPipe is unavailable in this browser. Please refresh and try again.',
        )
      } finally {
        setIsLoadingModel(false)
      }
    }

    initializeHandLandmarker()

    return () => {
      handLandmarkerRef.current?.close()
      stopCamera()
    }
  }, [stopCamera])

  useEffect(() => {
    const handleResize = () => renderCanvas(strokes)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [renderCanvas, strokes])

  const startCamera = useCallback(async () => {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setError('This browser does not support camera access.')
      return
    }

    setIsLoadingCamera(true)
    setError('')

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      })

      streamRef.current = stream

      if (videoRef.current) {
        videoRef.current.srcObject = stream
        videoRef.current.muted = true
        videoRef.current.playsInline = true
        await videoRef.current.play()
      }

      setCameraStarted(true)
      setStatus('Camera Ready')
      setHandDetected(false)
      setIsDrawing(false)
      renderCanvas(strokes)
    } catch (cameraError) {
      const message = cameraError.name === 'NotAllowedError'
        ? 'Camera permission was denied. Please allow access to continue.'
        : cameraError.name === 'NotFoundError'
          ? 'No camera was found on this device.'
          : cameraError.name === 'NotReadableError'
            ? 'The camera is already in use by another app.'
            : 'The camera could not be started. Please try again.'

      setError(message)
      setCameraStarted(false)
      setStatus('Camera Ready')
    } finally {
      setIsLoadingCamera(false)
    }
  }, [renderCanvas, strokes])

  const beginTracking = useCallback(() => {
    const video = videoRef.current
    const detector = handLandmarkerRef.current

    if (!video || !detector || !cameraStarted) {
      return
    }

    const detect = () => {
      const currentVideo = videoRef.current
      const currentDetector = handLandmarkerRef.current
      if (!currentVideo || !currentDetector || currentVideo.readyState < 2) {
        animationFrameRef.current = requestAnimationFrame(detect)
        return
      }

      const result = currentDetector.detectForVideo(currentVideo, performance.now())
      const hand = result.landmarks?.[0]

      if (!hand) {
        setHandDetected(false)
        setStatus('No Hand Detected')
        gestureRef.current = 'none'

        if (pendingStrokeRef.current) {
          finalizeStroke()
        }

        setIsDrawing(false)
        animationFrameRef.current = requestAnimationFrame(detect)
        return
      }

      setHandDetected(true)

      const indexTip = hand[8]
      const indexPip = hand[6]
      const middleTip = hand[12]
      const middlePip = hand[10]
      const ringTip = hand[16]
      const ringPip = hand[14]
      const pinkyTip = hand[20]
      const pinkyPip = hand[18]
      const thumbTip = hand[4]
      const pinchDistance = distanceBetween(thumbTip, indexTip)
      const pinchDetected = pinchDistance < 0.08
      const raised = isIndexRaised(hand)
      const allFingersCurled =
        indexTip.y > indexPip.y &&
        middleTip.y > middlePip.y &&
        ringTip.y > ringPip.y &&
        pinkyTip.y > pinkyPip.y
      const point = mapToNormalized(indexTip)

      if (smoothedPointRef.current) {
        const next = {
          x: smoothedPointRef.current.x + (point.x - smoothedPointRef.current.x) * 0.45,
          y: smoothedPointRef.current.y + (point.y - smoothedPointRef.current.y) * 0.45,
        }
        smoothedPointRef.current = next
      } else {
        smoothedPointRef.current = point
      }

      const smoothedPoint = smoothedPointRef.current

      if (pinchDetected && gestureRef.current !== 'pinch') {
        gestureRef.current = 'pinch'
        setStatus('Object Burst')
        setIsDrawing(false)
        setObjects((current) => [
          ...current,
          {
            id: Date.now() + Math.random(),
            x: smoothedPoint.x,
            y: smoothedPoint.y,
            type: ['circle', 'square', 'triangle', 'star'][Math.floor(Math.random() * 4)],
            size: 0.045 + Math.random() * 0.03,
            color: `hsl(${Math.floor(Math.random() * 360)} 78% 58%)`,
            rotation: (Math.random() - 0.5) * 2.2,
          },
        ])
        if (pendingStrokeRef.current) {
          finalizeStroke()
        }
      } else if (allFingersCurled && gestureRef.current !== 'fist') {
        gestureRef.current = 'fist'
        setStatus('Object Burst')
        setIsDrawing(false)
        setObjects((current) => [
          ...current,
          {
            id: Date.now() + Math.random(),
            x: smoothedPoint.x,
            y: smoothedPoint.y,
            type: ['circle', 'square', 'triangle', 'star'][Math.floor(Math.random() * 4)],
            size: 0.04 + Math.random() * 0.025,
            color: `hsl(${Math.floor(Math.random() * 360)} 70% 60%)`,
            rotation: (Math.random() - 0.5) * 2.8,
          },
        ])
        if (pendingStrokeRef.current) {
          finalizeStroke()
        }
      } else if (raised && !pinchDetected && !allFingersCurled) {
        if (gestureRef.current !== 'draw') {
          gestureRef.current = 'draw'
        }
        setStatus('Drawing')
        setIsDrawing(true)

        if (!pendingStrokeRef.current) {
          pendingStrokeRef.current = {
            points: [smoothedPoint],
            color: brushColor,
            size: brushSize,
            eraser: eraserMode,
          }
          lastPointRef.current = smoothedPoint
          renderCanvas(strokes, pendingStrokeRef.current)
        } else {
          const previousPoint = lastPointRef.current
          if (
            previousPoint &&
            distanceBetween(previousPoint, smoothedPoint) > 0.004
          ) {
            pendingStrokeRef.current.points.push(smoothedPoint)
            lastPointRef.current = smoothedPoint
            renderCanvas(strokes, pendingStrokeRef.current)
          }
        }
      } else {
        if (gestureRef.current !== 'idle') {
          gestureRef.current = 'idle'
        }
        setStatus('Hand Detected')
        setIsDrawing(false)

        if (pendingStrokeRef.current) {
          finalizeStroke()
        }
      }

      animationFrameRef.current = requestAnimationFrame(detect)
    }

    animationFrameRef.current = requestAnimationFrame(detect)
  }, [brushColor, brushSize, cameraStarted, eraserMode, finalizeStroke, renderCanvas, strokes])

  useEffect(() => {
    if (cameraStarted) {
      beginTracking()
    }

    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current)
        animationFrameRef.current = 0
      }
    }
  }, [beginTracking, cameraStarted])

  const undoLastStroke = () => {
    if (strokes.length === 0) {
      return
    }

    const last = strokes[strokes.length - 1]
    setRedoStack((current) => [...current, last])
    setStrokes((current) => current.slice(0, -1))
  }

  const redoLastStroke = () => {
    if (redoStack.length === 0) {
      return
    }

    const next = redoStack[redoStack.length - 1]
    setRedoStack((current) => current.slice(0, -1))
    setStrokes((current) => [...current, next])
  }

  const clearCanvas = () => {
    setStrokes([])
    setObjects([])
    setRedoStack([])
    pendingStrokeRef.current = null
    lastPointRef.current = null
    smoothedPointRef.current = null
    gestureRef.current = 'none'
    renderCanvas([], null, [])
  }

  const saveDrawing = () => {
    const canvas = canvasRef.current
    if (!canvas) {
      return
    }

    const link = document.createElement('a')
    link.download = 'air-canvas-drawing.png'
    link.href = canvas.toDataURL('image/png')
    link.click()
  }

  const currentStatus =
    error ||
    (isLoadingModel ? 'Loading hand tracking...' : status)

  return (
    <div className="app-shell">
      <header className="app-header">
        <div>
          <p className="eyebrow">Air Canvas</p>
          <h1>Write in the air. Create on screen.</h1>
        </div>
      </header>

      <main className="workspace">
        <section className="viewer-panel card">
          <div className="viewer-stage" ref={stageRef}>
            <video
              ref={videoRef}
              className={`camera-feed ${cameraStarted ? 'is-live' : ''}`}
              autoPlay
              playsInline
              muted
            />
            <canvas ref={canvasRef} className="drawing-layer" />
            {!cameraStarted && !error && !isLoadingCamera && (
              <div className="empty-state">
                <p>Start the camera to begin drawing.</p>
              </div>
            )}
            {error && <div className="error-banner">{error}</div>}
            <div className="status-row" aria-live="polite">
              <span className={`status-dot ${handDetected ? 'active' : ''}`} />
              <span>{currentStatus}</span>
            </div>
            {(isLoadingCamera || isLoadingModel) && (
              <div className="loading-overlay">
                {isLoadingCamera ? 'Accessing camera...' : 'Loading hand model...'}
              </div>
            )}
          </div>
        </section>

        <aside className="sidebar">
          <div className="card controls-panel">
            <div className="controls-header">
              <h2>Controls</h2>
            </div>

            <div className="button-grid">
              <button type="button" onClick={startCamera} disabled={cameraStarted || isLoadingCamera}>
                {isLoadingCamera ? 'Starting...' : 'Start Camera'}
              </button>
              <button type="button" className="secondary" onClick={stopCamera} disabled={!cameraStarted}>
                Stop Camera
              </button>
              <button type="button" className="secondary" onClick={clearCanvas}>
                Clear Canvas
              </button>
              <button type="button" className="secondary" onClick={undoLastStroke} disabled={strokes.length === 0}>
                Undo
              </button>
              <button type="button" className="secondary" onClick={redoLastStroke} disabled={redoStack.length === 0}>
                Redo
              </button>
              <button type="button" onClick={saveDrawing}>
                Save PNG
              </button>
            </div>

            <div className="tool-settings">
              <label className="field">
                <span>Brush color</span>
                <input
                  type="color"
                  value={brushColor}
                  onChange={(event) => setBrushColor(event.target.value)}
                />
              </label>

              <label className="field slider-field">
                <span>Brush size</span>
                <input
                  type="range"
                  min="2"
                  max="24"
                  step="1"
                  value={brushSize}
                  onChange={(event) => setBrushSize(Number(event.target.value))}
                />
              </label>

              <label className="toggle-row">
                <input
                  type="checkbox"
                  checked={eraserMode}
                  onChange={(event) => setEraserMode(event.target.checked)}
                />
                <span>Eraser mode</span>
              </label>
            </div>
          </div>

          <div className="card instruction-card">
            <h3>How to use</h3>
            <ol>
              <li>Allow camera access.</li>
              <li>Hold your hand in front of the camera.</li>
              <li>Raise your index finger to draw.</li>
              <li>Move your finger through the air to create strokes.</li>
              <li>Lower your finger to stop drawing.</li>
              <li>Pinch your thumb and index finger together to spawn a random object.</li>
              <li>Make a fist to create a quick burst of random shapes.</li>
            </ol>
          </div>
        </aside>
      </main>
      <SpeedInsights />
    </div>
  )
}

export default App
