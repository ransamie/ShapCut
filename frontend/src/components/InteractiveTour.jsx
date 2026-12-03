import { useState, useEffect, useRef } from 'react';
import { X, ChevronRight, ChevronLeft, Scissors, Upload, Download, Sparkles } from 'lucide-react';
import './InteractiveTour.css';

const TOUR_STEPS = [
  {
    title: 'Welcome to ShapCut',
    description: 'Turn long videos into short clips in 4 clear steps — completely offline on your computer.',
    isBrand: true,
  },
  {
    title: '1. Drop Your Video',
    description: 'Drop any MP4, MOV, MKV, AVI, or WebM file. ShapCut loads it locally and starts transcribing speech right away.',
    icon: <Upload size={30} className="tour-icon" />,
  },
  {
    title: '2. Clean & Find Best Clips',
    description: 'Review or edit captions, then click "Find Best Clips" to automatically pick the strongest moments.',
    icon: <Sparkles size={30} className="tour-icon accent" />,
  },
  {
    title: '3. Fine-Tune on Timeline',
    description: 'Preview clips, adjust start/end times on the timeline, or check caption lines to add your own cuts.',
    icon: <Scissors size={30} className="tour-icon" />,
  },
  {
    title: '4. Export Ready-to-Post Shorts',
    description: 'Pick 16:9 or 9:16 vertical framing, optionally burn captions, and export individual clips or a merged reel.',
    icon: <Download size={30} className="tour-icon success" />,
  },
];

export default function InteractiveTour() {
  const [isOpen, setIsOpen] = useState(false);
  const [currentStep, setCurrentStep] = useState(0);
  const dialogRef = useRef(null);

  useEffect(() => {
    let timer = null;
    if (!localStorage.getItem('shapcut_has_seen_tour')) {
      timer = setTimeout(() => setIsOpen(true), 900);
    }

    const handleTrigger = () => {
      setCurrentStep(0);
      setIsOpen(true);
    };

    window.addEventListener('trigger-app-tour', handleTrigger);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('trigger-app-tour', handleTrigger);
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      dialog.showModal();
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  const handleClose = () => {
    localStorage.setItem('shapcut_has_seen_tour', 'true');
    setIsOpen(false);
  };

  const handleNext = () => {
    if (currentStep < TOUR_STEPS.length - 1) {
      setCurrentStep(s => s + 1);
    } else {
      handleClose();
    }
  };

  const handlePrev = () => {
    if (currentStep > 0) {
      setCurrentStep(s => s - 1);
    }
  };

  const step = TOUR_STEPS[currentStep];

  return (
    <dialog
      ref={dialogRef}
      className="tour-dialog"
      aria-labelledby="tour-dialog-title"
      onClose={handleClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) handleClose();
      }}
    >
      <div className="tour-modal">
        <button type="button" className="tour-close" onClick={handleClose} aria-label="Close tour">
          <X size={18} />
        </button>

        <div className="tour-content">
          {step.isBrand ? (
            <div className="tour-brand-wrap">
              <img src="./logo.png" alt="ShapCut" className="tour-brand-logo" />
            </div>
          ) : (
            <div className="tour-icon-wrapper" aria-hidden="true">
              {step.icon}
            </div>
          )}
          <h1 id="tour-dialog-title" className="tour-title">{step.title}</h1>
          <p className="tour-desc">{step.description}</p>
        </div>

        <div className="tour-footer">
          <div className="tour-progress" role="tablist" aria-label="Tour steps">
            {TOUR_STEPS.map((s, idx) => (
              <button
                key={s.title}
                type="button"
                role="tab"
                aria-selected={idx === currentStep}
                aria-label={`Step ${idx + 1}: ${s.title}`}
                className={`tour-dot ${idx === currentStep ? 'active' : ''}`}
                onClick={() => setCurrentStep(idx)}
              />
            ))}
          </div>
          <div className="tour-actions">
            {currentStep > 0 && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={handlePrev}>
                <ChevronLeft size={15} /> Back
              </button>
            )}
            <button type="button" className="btn btn-primary btn-sm" onClick={handleNext} autoFocus>
              {currentStep === TOUR_STEPS.length - 1 ? 'Start Editing' : 'Next'}
              {currentStep < TOUR_STEPS.length - 1 && <ChevronRight size={15} />}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
