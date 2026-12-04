'use client';

import { useEffect } from 'react';

export default function Boot() {
  useEffect(() => {
    let cancelled = false;
    import('../src/client/app.js').then((m) => {
      if (!cancelled) m.start(document.getElementById('app'));
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}
