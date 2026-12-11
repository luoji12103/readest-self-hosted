'use client';

import { useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { handleAuthCallback, parseOAuthCallbackUrl } from '@/helpers/auth';

export default function AuthCallback() {
  const router = useRouter();
  const { login } = useAuth();
  const handled = useRef(false);

  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    const callbackUrl = window.location.href;
    const params = parseOAuthCallbackUrl(callbackUrl);

    handleAuthCallback({
      ...params,
      next: params.next ?? '/',
      callbackUrl,
      login,
      navigate: router.push,
    });
  }, [login, router]);

  return (
    <div className='fixed inset-0 z-50 flex items-center justify-center'>
      <span className='loading loading-infinity loading-xl w-20' />
    </div>
  );
}
