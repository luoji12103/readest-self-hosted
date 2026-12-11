import { useRouter } from 'next/navigation';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { deleteUser } from '@/libs/user';
import { deleteAllBooks } from '@/services/deleteLibraryService';
import { useLibraryStore } from '@/store/libraryStore';
import { eventDispatcher } from '@/utils/event';
import { saveSysSettings } from '@/helpers/settings';
import { navigateToLibrary, navigateToResetPassword, navigateToUpdatePassword } from '@/utils/nav';
import { isServerGenerationCurrent } from '@/services/runtimeConfig';
import { useServerGeneration } from './useServerGeneration';

export const useUserActions = () => {
  const generation = useServerGeneration();
  const router = useRouter();
  const { envConfig, appService } = useEnv();
  const { logout } = useAuth();

  const handleLogout = () => {
    if (!isServerGenerationCurrent(generation)) return;
    logout();
    saveSysSettings(envConfig, 'keepLogin', false);
    navigateToLibrary(router);
  };

  const handleResetPassword = () => {
    navigateToResetPassword(router);
  };

  const handleUpdateEmail = () => {
    navigateToUpdatePassword(router);
  };

  const handleConfirmDelete = async (errorMessage: string) => {
    if (!isServerGenerationCurrent(generation)) return;
    try {
      await deleteUser();
      handleLogout();
    } catch (error) {
      if (!isServerGenerationCurrent(generation)) return;
      console.error('Error deleting user:', error);
      eventDispatcher.dispatch('toast', {
        type: 'error',
        message: errorMessage,
      });
    }
  };

  const handleDeleteAllBooks = async (successMessage: string, errorMessage: string) => {
    if (!appService || !isServerGenerationCurrent(generation)) return;
    try {
      await deleteAllBooks(appService);
      if (!isServerGenerationCurrent(generation)) return;
      useLibraryStore.getState().setLibrary([]);
      eventDispatcher.dispatch('toast', {
        type: 'success',
        message: successMessage,
      });
    } catch (error) {
      if (!isServerGenerationCurrent(generation)) return;
      console.error('Error deleting all books:', error);
      eventDispatcher.dispatch('toast', {
        type: 'error',
        message: errorMessage,
      });
    }
  };

  return {
    handleLogout,
    handleUpdateEmail,
    handleResetPassword,
    handleConfirmDelete,
    handleDeleteAllBooks,
  };
};
