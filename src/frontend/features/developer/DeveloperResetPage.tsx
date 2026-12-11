// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Developer: Reset Super Admin password
// ═══════════════════════════════════════════════════════════════

import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound, Lock, Eye, EyeOff, ShieldAlert, ArrowLeft } from 'lucide-react';
import { useToast } from '../../components/ui';

const G = {
  navy: '#0f172a',
  surface: '#ffffff',
  border: '#e2e8f0',
  text: '#1e293b',
  textSub: '#64748b',
  textMid: '#475569',
  gold: '#b89030',
  danger: '#ef4444',
};

const font = "'Inter', sans-serif";

const inp = {
  width: '100%',
  padding: '11px 14px',
  border: `1px solid ${G.border}`,
  borderRadius: 10,
  fontSize: 14,
  fontFamily: font,
  color: G.text,
  background: G.surface,
  outline: 'none',
  boxSizing: 'border-box' as const,
};

const labelStyle: React.CSSProperties = {
  display: 'block',
  fontSize: 11,
  fontWeight: 600,
  color: G.textMid,
  marginBottom: 6,
  fontFamily: font,
  textTransform: 'uppercase',
  letterSpacing: '0.05em',
};

const iconPos: React.CSSProperties = {
  position: 'absolute',
  left: 12,
  top: '50%',
  transform: 'translateY(-50%)',
  color: G.textSub,
};

const primaryBtn = (disabled: boolean): React.CSSProperties => ({
  width: '100%',
  padding: 12,
  background: G.gold,
  border: 'none',
  borderRadius: 10,
  color: '#fff',
  fontSize: 14,
  fontWeight: 700,
  cursor: disabled ? 'wait' : 'pointer',
  fontFamily: font,
  opacity: disabled ? 0.8 : 1,
});

const linkBtn: React.CSSProperties = {
  background: 'none',
  border: 'none',
  padding: 0,
  color: G.textSub,
  fontSize: 13,
  cursor: 'pointer',
  fontFamily: font,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
};

interface ISuperAdmin {
  id: number;
  userIdHandle: string;
  fullName: string;
}

export const DeveloperResetPage: React.FC = () => {
  const navigate = useNavigate();
  const { showToast } = useToast();

  const [role, setRole] = useState<'HOST' | 'CLIENT' | null>(null);
  const [devKey, setDevKey] = useState('');
  const [admins, setAdmins] = useState<ISuperAdmin[] | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = (await window.api.invoke('db:get-config')) as any;
        if (alive) setRole(res?.data?.role === 'CLIENT' ? 'CLIENT' : 'HOST');
      } catch {
        if (alive) setRole('HOST');
      }
    })();
    return () => {
      alive = false;
      // Never keep the developer key around
      setDevKey('');
    };
  }, []);

  const backToLogin = () => navigate('/login');

  const unlock = async () => {
    if (busy) return;
    if (!devKey) {
      setError('Enter the developer pass key.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = (await window.api.invoke('dev:verify-key', { key: devKey })) as any;
      if (res?.success) {
        const list: ISuperAdmin[] = res.data?.superAdmins ?? [];
        if (list.length === 0) {
          setError('No Super Admin accounts found.');
        } else {
          setAdmins(list);
          setSelectedId(list.length === 1 ? list[0].id : null);
        }
      } else {
        setError(res?.error || 'Verification failed.');
      }
    } catch (e: any) {
      setError(e?.message || 'Verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const validate = (): string | null => {
    if (selectedId === null) return 'Select a Super Admin account.';
    if (newPassword.length < 8) return 'Password must be at least 8 characters.';
    if (!/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
      return 'Password must contain at least one letter and one digit.';
    }
    if (newPassword !== confirmPassword) return 'Passwords do not match.';
    return null;
  };

  const reset = async () => {
    if (busy) return;
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = (await window.api.invoke('dev:reset-superadmin', {
        key: devKey,
        userId: selectedId,
        newPassword,
      })) as any;
      if (res?.success) {
        showToast(`Super Admin password reset for ${res.data?.userIdHandle ?? ''}`, 'success');
        setDevKey('');
        setNewPassword('');
        setConfirmPassword('');
        setAdmins(null);
        setSelectedId(null);
        navigate('/login');
      } else {
        setError(res?.error || 'Reset failed.');
      }
    } catch (e: any) {
      setError(e?.message || 'Reset failed.');
    } finally {
      setBusy(false);
    }
  };

  const eyeBtn = (
    <button
      type="button"
      onClick={() => setShowPw((v) => !v)}
      style={{
        position: 'absolute',
        right: 12,
        top: '50%',
        transform: 'translateY(-50%)',
        color: G.textSub,
        display: 'flex',
        padding: 4,
        background: 'none',
        border: 'none',
        cursor: 'pointer',
      }}
    >
      {showPw ? <EyeOff size={16} /> : <Eye size={16} />}
    </button>
  );

  const errorBox = error && (
    <div
      style={{
        fontSize: 12,
        color: G.danger,
        background: '#fef2f2',
        border: '1px solid #fecaca',
        borderRadius: 8,
        padding: '8px 10px',
        fontFamily: font,
      }}
    >
      {error}
    </div>
  );

  let body: React.ReactNode;

  if (role === null) {
    body = <p style={{ color: G.textSub, fontSize: 13, fontFamily: font }}>Loading...</p>;
  } else if (role !== 'HOST') {
    body = (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        <p style={{ margin: 0, fontSize: 14, color: G.text, fontFamily: font }}>
          Developer tools are only available on the main (Host) PC.
        </p>
        <button type="button" onClick={backToLogin} style={primaryBtn(false)}>
          Back to login
        </button>
      </div>
    );
  } else if (!admins) {
    body = (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          unlock();
        }}
        style={{ display: 'flex', flexDirection: 'column', gap: 18 }}
      >
        <div>
          <label style={labelStyle}>Developer pass key</label>
          <div style={{ position: 'relative' }}>
            <KeyRound size={16} style={iconPos} />
            <input
              type="password"
              autoFocus
              autoComplete="off"
              disabled={busy}
              value={devKey}
              onChange={(e) => setDevKey(e.target.value)}
              placeholder="••••••••"
              style={{ ...inp, paddingLeft: 38 }}
            />
          </div>
        </div>
        {errorBox}
        <button type="submit" disabled={busy} style={primaryBtn(busy)}>
          {busy ? 'Verifying...' : 'Unlock'}
        </button>
        <div>
          <button type="button" onClick={() => navigate(-1)} style={linkBtn}>
            <ArrowLeft size={14} /> Cancel
          </button>
        </div>
      </form>
    );
  } else {
    body = (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          reset();
        }}
        style={{ display: 'flex', flexDirection: 'column', gap: 18 }}
      >
        <div>
          <label style={labelStyle}>Super Admin account</label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {admins.map((a) => (
              <label
                key={a.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '9px 12px',
                  border: `1px solid ${selectedId === a.id ? G.gold : G.border}`,
                  borderRadius: 10,
                  cursor: 'pointer',
                  fontFamily: font,
                  fontSize: 13,
                  color: G.text,
                }}
              >
                <input
                  type="radio"
                  name="superAdmin"
                  checked={selectedId === a.id}
                  onChange={() => setSelectedId(a.id)}
                />
                <span style={{ fontWeight: 600 }}>{a.userIdHandle}</span>
                <span style={{ color: G.textSub }}>{a.fullName}</span>
              </label>
            ))}
          </div>
        </div>

        <div>
          <label style={labelStyle}>New password</label>
          <div style={{ position: 'relative' }}>
            <Lock size={16} style={iconPos} />
            <input
              type={showPw ? 'text' : 'password'}
              autoComplete="new-password"
              disabled={busy}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              style={{ ...inp, paddingLeft: 38, paddingRight: 38 }}
            />
            {eyeBtn}
          </div>
          <span style={{ fontSize: 11, color: G.textSub, fontFamily: font }}>
            At least 8 characters with a letter and a digit.
          </span>
        </div>

        <div>
          <label style={labelStyle}>Confirm password</label>
          <div style={{ position: 'relative' }}>
            <Lock size={16} style={iconPos} />
            <input
              type={showPw ? 'text' : 'password'}
              autoComplete="new-password"
              disabled={busy}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              style={{ ...inp, paddingLeft: 38 }}
            />
          </div>
        </div>

        {errorBox}
        <button type="submit" disabled={busy} style={primaryBtn(busy)}>
          {busy ? 'Resetting...' : 'Reset password'}
        </button>
        <div>
          <button type="button" onClick={backToLogin} style={linkBtn}>
            <ArrowLeft size={14} /> Cancel
          </button>
        </div>
      </form>
    );
  }

  return (
    <div
      style={{
        minHeight: '100vh',
        background: G.navy,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        boxSizing: 'border-box',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 440,
          background: G.surface,
          borderRadius: 20,
          padding: '32px 30px',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.4)',
          boxSizing: 'border-box',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 22 }}>
          <div style={{ background: '#FEF3C7', padding: 10, borderRadius: 12, color: G.gold, display: 'flex' }}>
            <ShieldAlert size={22} />
          </div>
          <div>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: G.text, fontFamily: font }}>
              {admins ? 'Reset Super Admin password' : 'Developer Access'}
            </h2>
            <p style={{ margin: '2px 0 0', fontSize: 12, color: G.textSub, fontFamily: font }}>
              {admins ? 'Choose an account and set a new password' : 'Enter the developer pass key to continue'}
            </p>
          </div>
        </div>
        {body}
      </div>
    </div>
  );
};

export default DeveloperResetPage;
