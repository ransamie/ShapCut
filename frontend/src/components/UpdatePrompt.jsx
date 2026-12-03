import React, { useState, useEffect } from 'react';
import './UpdatePrompt.css';
import { X, ExternalLink, Download } from 'lucide-react';
import packageJson from '../../package.json';

const SNOOZE_DURATION = 24 * 60 * 60 * 1000;

function isNewerVersion(current, remote) {
  const currentParts = current.replace('v', '').split('.').map(Number);
  const remoteParts = remote.replace('v', '').split('.').map(Number);

  for (let i = 0; i < Math.max(currentParts.length, remoteParts.length); i++) {
    const c = currentParts[i] || 0;
    const r = remoteParts[i] || 0;
    if (r > c) return true;
    if (r < c) return false;
  }
  return false;
}

export default function UpdatePrompt() {
  const [updateInfo, setUpdateInfo] = useState(null);
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    const checkUpdate = async () => {
      try {
        const snoozedUntil = localStorage.getItem('shapcut_update_snoozed_until');
        if (snoozedUntil && Date.now() < parseInt(snoozedUntil, 10)) {
          return;
        }

        const response = await fetch('https://api.github.com/repos/ransamie/ShapCut/releases/latest');
        if (!response.ok) return;
        const data = await response.json();

        const currentVersion = packageJson.version;
        if (data?.tag_name && isNewerVersion(currentVersion, data.tag_name)) {
          setUpdateInfo(data);
          setIsVisible(true);
        }
      } catch (error) {
        console.error('Failed to check for updates:', error);
      }
    };

    checkUpdate();
    const interval = setInterval(checkUpdate, 6 * 60 * 60 * 1000);
    return () => clearInterval(interval);
  }, []);

  const handleSnooze = () => {
    localStorage.setItem('shapcut_update_snoozed_until', String(Date.now() + SNOOZE_DURATION));
    setIsVisible(false);
  };

  const handleDownload = () => {
    window.open(updateInfo.html_url, '_blank');
    setIsVisible(false);
  };

  if (!isVisible || !updateInfo) return null;

  return (
    <aside className="update-prompt-overlay" aria-label="Application update">
      <div className="update-prompt-modal">
        <button type="button" className="update-prompt-close" onClick={handleSnooze} aria-label="Dismiss update notification">
          <X size={16} />
        </button>
        <div className="update-prompt-header">
          <Download size={18} className="update-icon" aria-hidden="true" />
          <h2>Update Available ({updateInfo.tag_name})</h2>
        </div>
        <div className="update-prompt-content">
          <p>A newer version of ShapCut is ready. Current: v{packageJson.version}.</p>
        </div>
        <div className="update-prompt-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleSnooze}>
            Later
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={handleDownload}>
            Download <ExternalLink size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </aside>
  );
}
