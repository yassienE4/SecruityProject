'use client';

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';

/**
 * Arabic notices are off by default and shown beside the English text when the
 * reader turns them on. The choice is a per-browser display preference kept in
 * localStorage; it holds no account data, and a blocked or empty store simply
 * leaves the notices off.
 */
const storageKey = 'aegis.arabic-notices';

type Language = { arabic: boolean; setArabic: (value: boolean) => void };

const LanguageContext = createContext<Language>({
  arabic: false,
  setArabic: () => undefined,
});

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [arabic, setState] = useState(false);
  useEffect(() => {
    try {
      setState(window.localStorage.getItem(storageKey) === 'on');
    } catch {
      // Storage unavailable: keep the default.
    }
  }, []);
  function setArabic(value: boolean) {
    setState(value);
    try {
      window.localStorage.setItem(storageKey, value ? 'on' : 'off');
    } catch {
      // Storage unavailable: the choice lasts until the page is reloaded.
    }
  }
  return (
    <LanguageContext.Provider value={{ arabic, setArabic }}>
      {children}
    </LanguageContext.Provider>
  );
}

export function ArabicToggle() {
  const { arabic, setArabic } = useContext(LanguageContext);
  return (
    <button
      type="button"
      className="language-toggle"
      aria-pressed={arabic}
      onClick={() => setArabic(!arabic)}
    >
      <span lang="ar">العربية</span>
      <span>Arabic notices</span>
    </button>
  );
}

/** An Arabic translation of the English notice next to it. */
export function Arabic({ children }: { children: ReactNode }) {
  const { arabic } = useContext(LanguageContext);
  return (
    <p lang="ar" dir="rtl" className="arabic" hidden={!arabic}>
      {children}
    </p>
  );
}
