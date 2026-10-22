'use client';

import { useEffect, useRef } from 'react';

export type Feedback = { kind: 'success' | 'error'; message: string } | null;

export function AccountFeedback({ feedback }: { feedback: Feedback }) {
  const reference = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (feedback) reference.current?.focus();
  }, [feedback]);
  return feedback ? (
    <p
      id="account-feedback"
      ref={reference}
      role={feedback.kind === 'error' ? 'alert' : 'status'}
      tabIndex={-1}
      className={`account-feedback ${feedback.kind}`}
    >
      {feedback.message}
    </p>
  ) : null;
}
