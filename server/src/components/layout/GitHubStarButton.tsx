'use client';

import { useEffect, useRef } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const GitHubStarButton = () => {
  const containerRef = useRef<HTMLDivElement>(null);
  const { t } = useTranslation('msp/core');
  // Keyed on the rendered strings, not on `t`: i18n hands over from the server-seeded instance to the
  // browser one on first load, which changes `t` even when both labels are identical and would otherwise
  // tear the widget down and load the external script a second time.
  const ariaLabel = t('githubStar.ariaLabel', {
    repository: 'Nine-Minds/alga-psa',
    defaultValue: 'Star {{repository}} on GitHub',
  });
  const label = t('githubStar.label', { defaultValue: 'Star' });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const anchor = document.createElement('a');
    anchor.className = 'github-button';
    anchor.href = 'https://github.com/Nine-Minds/alga-psa';
    anchor.setAttribute('data-color-scheme', 'no-preference: dark; light: dark; dark: dark;');
    anchor.setAttribute('data-icon', 'octicon-star');
    anchor.setAttribute('data-show-count', 'false');
    anchor.setAttribute('data-size', 'small');
    anchor.setAttribute('aria-label', ariaLabel);
    anchor.textContent = label;
    container.appendChild(anchor);

    const script = document.createElement('script');
    script.src = 'https://buttons.github.io/buttons.js';
    script.async = true;
    document.body.appendChild(script);

    return () => {
      container.innerHTML = '';
      script.remove();
    };
  }, [ariaLabel, label]);

  return <div ref={containerRef} className="flex items-center mt-title" />;
};

export default GitHubStarButton;
