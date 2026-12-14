import { useEffect, useMemo } from 'react';
import { useAuth } from '@/context/AuthContext';
import { QuotaType, UserPlan } from '@/types/quota';
import {
  getCustomizationPurchased,
  getStoragePlanData,
  getTranslationPlanData,
  getUserProfilePlan,
} from '@/utils/access';
import {
  setCachedCustomizationPurchased,
  setCachedUserPlan,
} from '@/services/sync/cloudSyncProvider';
import { isServerGenerationCurrent } from '@/services/runtimeConfig';
import { useServerGeneration } from './useServerGeneration';
import { useTranslation } from './useTranslation';

export const useQuotaStats = (briefName = false) => {
  const generation = useServerGeneration();
  const _ = useTranslation();
  const { token, user } = useAuth();
  const { quotas, userProfilePlan, customizationPurchased } = useMemo<{
    quotas: QuotaType[];
    userProfilePlan?: UserPlan;
    customizationPurchased: boolean;
  }>(() => {
    if (!user || !token) {
      return { quotas: [], customizationPurchased: false };
    }

    const storagPlan = getStoragePlanData(token);
    const inGB = storagPlan.quota > 1e9;
    const storageQuota: QuotaType = {
      name: briefName ? _('Storage') : _('Cloud Sync Storage'),
      tooltip: _('{{percentage}}% of Cloud Sync Space Used.', {
        percentage: Math.round((storagPlan.usage / storagPlan.quota) * 100),
      }),
      used: parseFloat((storagPlan.usage / 1024 / 1024 / (inGB ? 1024 : 1)).toFixed(2)),
      total: Math.round((storagPlan.quota / 1024 / 1024 / (inGB ? 1024 : 1)) * 10) / 10,
      unit: inGB ? 'GB' : 'MB',
    };
    const translationPlan = getTranslationPlanData(token);
    const now = new Date();
    const translationResetAt = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
    );
    const translationQuota: QuotaType = {
      name: briefName ? _('Translation') : _('Translation Characters'),
      tooltip: _('{{percentage}}% of Daily Translation Characters Used.', {
        percentage: Math.round((translationPlan.usage / translationPlan.quota) * 100),
      }),
      used: Math.round(translationPlan.usage / 1024),
      total: Math.round(translationPlan.quota / 1024),
      unit: 'K',
      resetAt: translationResetAt,
    };
    return {
      quotas: [storageQuota, translationQuota],
      userProfilePlan: getUserProfilePlan(token),
      customizationPurchased: getCustomizationPurchased(token),
    };
  }, [token, user, briefName, _]);

  useEffect(() => {
    if (!isServerGenerationCurrent(generation)) return;
    // Non-React modules (transferManager, syncCategories) need the plan
    // synchronously for the cloud-sync provider gate; cache it here, the
    // one place the plan is resolved from the JWT.
    setCachedUserPlan(userProfilePlan);
    setCachedCustomizationPurchased(customizationPurchased);
  }, [userProfilePlan, customizationPurchased, generation]);

  return {
    quotas,
    userProfilePlan,
    customizationPurchased,
  };
};
