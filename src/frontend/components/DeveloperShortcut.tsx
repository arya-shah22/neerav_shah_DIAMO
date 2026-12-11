// Global Ctrl+Shift+L shortcut → developer Super Admin password reset (Host PC only)

import React, { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';

export const DeveloperShortcut: React.FC = () => {
  const navigate = useNavigate();

  useEffect(() => {
    const handler = async (e: KeyboardEvent) => {
      if (!(e.ctrlKey && e.shiftKey && (e.key === 'L' || e.key === 'l' || e.code === 'KeyL'))) return;
      e.preventDefault();
      try {
        const res = (await window.api.invoke('db:get-config')) as any;
        if (res?.data?.role === 'HOST') navigate('/developer/reset-superadmin');
      } catch {
        // silently ignore
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [navigate]);

  return null;
};
