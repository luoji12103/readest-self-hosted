import { useEffect, useState } from 'react';
import { fetchAndTransformIAPPlans, isIAPAvailable } from '@/libs/payment/iap/client';
import { fetchStripePlans } from '@/libs/payment/stripe/client';
import { AvailablePlan } from '@/types/quota';
import { stubTranslation as _ } from '@/utils/misc';
import { isServerGenerationCurrent } from '@/services/runtimeConfig';
import { useServerGeneration } from './useServerGeneration';

const IAP_PRODUCT_IDS = [
  'com.bilingify.readest.monthly.plus',
  'com.bilingify.readest.monthly.pro',
  'com.bilingify.readest.yearly.plus',
  'com.bilingify.readest.yearly.pro',
  'com.bilingify.readest.storage.1gb.purchase',
  'com.bilingify.readest.storage.2gb.purchase',
  'com.bilingify.readest.storage.5gb.purchase',
  'com.bilingify.readest.storage.10gb.purchase',
  'com.bilingify.readest.customization.purchase',
];

interface UseAvailablePlansParams {
  hasIAP: boolean;
  onError?: (message: string) => void;
}

export const useAvailablePlans = ({ hasIAP, onError }: UseAvailablePlansParams) => {
  const generation = useServerGeneration();
  const [availablePlans, setAvailablePlans] = useState<AvailablePlan[]>([]);
  const [iapAvailable, setIapAvailable] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    let active = true;
    const isCurrent = () => active && isServerGenerationCurrent(generation);
    const fetchPlans = async () => {
      if (!isCurrent()) return;
      setLoading(true);
      setError(null);

      try {
        const supportsIAP = hasIAP && (await isIAPAvailable());
        if (!isCurrent()) return;
        if (supportsIAP) {
          const plans = await fetchAndTransformIAPPlans(IAP_PRODUCT_IDS);
          if (!isCurrent()) return;
          setAvailablePlans(plans);
          setIapAvailable(true);
        } else {
          const plans = await fetchStripePlans();
          if (isCurrent()) setAvailablePlans(plans);
        }
      } catch (err) {
        if (!isCurrent()) return;
        const error = err instanceof Error ? err : new Error('Unknown error');
        setError(error);
        console.error(`Failed to fetch ${hasIAP ? 'IAP' : 'Stripe'} plans:`, error);

        if (onError) {
          onError(_('Failed to load subscription plans.'));
        }
      } finally {
        if (isCurrent()) setLoading(false);
      }
    };

    fetchPlans();
    return () => {
      active = false;
    };
  }, [hasIAP, onError, generation]);

  return { availablePlans, iapAvailable, loading, error };
};
