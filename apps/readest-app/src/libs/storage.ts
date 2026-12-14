import { rename } from '@tauri-apps/plugin-fs';
import { v4 as uuidv4 } from 'uuid';
import { getAPIBaseUrl, isWebAppPlatform } from '@/services/environment';
import { withLibraryLock } from '@/services/libraryLock';
import { AppService } from '@/types/system';
import {
  getServerGeneration,
  isServerGenerationCurrent,
  type ServerGeneration,
} from '@/services/runtimeConfig';
import { getUserID } from '@/utils/access';
import { fetchWithAuth } from '@/utils/fetch';
import {
  tauriUpload,
  tauriDownload,
  webUpload,
  webDownload,
  ProgressHandler,
  ProgressPayload,
} from '@/utils/transfer';

const getStorageApiEndpoint = (path: string) => `${getAPIBaseUrl()}/storage/${path}`;

const assertCurrentServer = (generation: ServerGeneration) => {
  if (!isServerGenerationCurrent(generation))
    throw new DOMException('Server changed', 'AbortError');
};

export const createProgressHandler = (
  totalFiles: number,
  completedFilesRef: { count: number },
  onProgress?: ProgressHandler,
) => {
  return (progress: ProgressPayload) => {
    const fileProgress = progress.progress / progress.total;
    const overallProgress = ((completedFilesRef.count + fileProgress) / totalFiles) * 100;

    if (onProgress) {
      onProgress({
        progress: overallProgress,
        total: 100,
        transferSpeed: progress.transferSpeed,
      });
    }
  };
};

export const uploadFile = async (
  file: File,
  fileFullPath: string,
  onProgress?: ProgressHandler,
  bookHash?: string,
  temp = false,
  media?: string,
) => {
  const generation = getServerGeneration();
  try {
    const response = await fetchWithAuth(getStorageApiEndpoint('upload'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fileName: file.name,
        fileSize: file.size,
        bookHash,
        temp,
        media,
      }),
    });

    const { uploadUrl, downloadUrl }: { uploadUrl: string; downloadUrl?: string } =
      await response.json();
    assertCurrentServer(generation);
    if (isWebAppPlatform()) {
      await webUpload(file, uploadUrl, onProgress);
    } else {
      await tauriUpload(uploadUrl, fileFullPath, 'PUT', onProgress);
    }
    assertCurrentServer(generation);
    return temp || media ? downloadUrl : undefined;
  } catch (error) {
    console.error('File upload failed:', error);
    if (error instanceof Error) {
      throw error;
    }
    throw new Error('File upload failed');
  }
};

// Replica file upload. Reuses the books-style signed-URL path so 1+ GB
// dictionaries bypass the CF Workers body limit (per plan-eng-review §1).
// `cfp` is the cloud file path (key under the user's prefix); it must
// already contain the kind + replica-id prefix from CLOUD_REPLICAS_SUBDIR.
// Filenames are server-validated (see src/libs/replicaSchemas.ts:validateFilename).
export const uploadReplicaFile = async (
  file: File,
  fileFullPath: string,
  cfp: string,
  replicaKind: string,
  replicaId: string,
  onProgress?: ProgressHandler,
) => {
  const generation = getServerGeneration();
  try {
    const response = await fetchWithAuth(getStorageApiEndpoint('upload'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fileName: cfp,
        fileSize: file.size,
        replicaKind,
        replicaId,
        temp: false,
      }),
    });

    const { uploadUrl }: { uploadUrl: string } = await response.json();
    assertCurrentServer(generation);
    if (isWebAppPlatform()) {
      await webUpload(file, uploadUrl, onProgress);
    } else {
      await tauriUpload(uploadUrl, fileFullPath, 'PUT', onProgress);
    }
    assertCurrentServer(generation);
  } catch (error) {
    console.error('Replica file upload failed:', error);
    if (error instanceof Error) throw error;
    throw new Error('Replica file upload failed');
  }
};

export const batchGetDownloadUrls = async (files: { lfp: string; cfp: string }[]) => {
  const generation = getServerGeneration();
  try {
    const userId = await getUserID();
    assertCurrentServer(generation);
    if (!userId) {
      throw new Error('Not authenticated');
    }
    const filePaths = files.map((file) => file.cfp);
    const fileKeys = filePaths.map((path) => `${userId}/${path}`);
    const response = await fetchWithAuth(getStorageApiEndpoint('download'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fileKeys }),
    });

    const { downloadUrls } = await response.json();
    assertCurrentServer(generation);
    return files.map((file) => {
      const fileKey = `${userId}/${file.cfp}`;
      return {
        lfp: file.lfp,
        cfp: file.cfp,
        downloadUrl: downloadUrls[fileKey],
      };
    });
  } catch (error) {
    console.error('Batch get download URLs failed:', error);
    throw new Error('Batch get download URLs failed');
  }
};

type DownloadFileParams = {
  appService: AppService;
  dst: string;
  cfp: string;
  url?: string;
  headers?: Record<string, string>;
  singleThreaded?: boolean;
  skipSslVerification?: boolean;
  onProgress?: ProgressHandler;
  generation?: ServerGeneration;
};

export const downloadFile = async ({
  appService,
  dst,
  cfp,
  url,
  headers,
  singleThreaded,
  skipSslVerification,
  onProgress,
  generation = url ? undefined : getServerGeneration(),
}: DownloadFileParams) => {
  try {
    let downloadUrl = url;
    if (!downloadUrl) {
      const userId = await getUserID();
      if (generation) assertCurrentServer(generation);
      if (!userId) {
        throw new Error('Not authenticated');
      }
      const fileKey = `${userId}/${cfp}`;
      const response = await fetchWithAuth(
        `${getStorageApiEndpoint('download')}?fileKey=${encodeURIComponent(fileKey)}`,
        {
          method: 'GET',
        },
      );

      const { downloadUrl: url } = await response.json();
      downloadUrl = url;
    }

    if (!downloadUrl) {
      throw new Error('No download URL available');
    }
    if (generation) assertCurrentServer(generation);

    if (isWebAppPlatform()) {
      const { headers: responseHeaders, blob } = await webDownload(
        downloadUrl,
        onProgress,
        headers,
      );
      const data = await blob.arrayBuffer();
      if (generation) assertCurrentServer(generation);
      await appService.writeFile(dst, 'None', data);
      return responseHeaders;
    }

    // Native transfers can outlive their server. Stage each cloud request in the same
    // directory so even overlapping downloads can only publish their own completed file.
    const dir = dst.slice(0, Math.max(dst.lastIndexOf('/'), dst.lastIndexOf('\\')) + 1);
    const target = generation ? `${dir}.readest-${uuidv4()}.part` : dst;
    try {
      return await tauriDownload(
        downloadUrl,
        target,
        onProgress,
        headers,
        undefined,
        singleThreaded,
        skipSslVerification,
        generation
          ? () =>
              // An already dispatched rename cannot be cancelled. Queue only
              // publication so the newest server always gets the last write.
              withLibraryLock(`download:${dst}`, async () => {
                assertCurrentServer(generation);
                await rename(target, dst);
              })
          : undefined,
      );
    } catch (error) {
      if (generation) {
        await appService.deleteFile(target, 'None').catch((cleanupError) => {
          console.warn('Failed to remove staged cloud download:', cleanupError);
        });
      }
      throw error;
    }
  } catch (error) {
    console.error(`File '${dst}' download failed:`, error);
    throw error;
  }
};

export const deleteFile = async (filePath: string) => {
  const generation = getServerGeneration();
  try {
    const userId = await getUserID();
    if (!isServerGenerationCurrent(generation)) return;
    if (!userId) {
      throw new Error('Not authenticated');
    }

    const fileKey = `${userId}/${filePath}`;
    await fetchWithAuth(
      `${getStorageApiEndpoint('delete')}?fileKey=${encodeURIComponent(fileKey)}`,
      {
        method: 'DELETE',
      },
    );
  } catch (error) {
    // Best-effort cloud cleanup: removing the remote copy is non-critical and
    // callers dispatch this without awaiting, so throwing here surfaces as an
    // unhandled promise rejection (Sentry READEST-5). Log and swallow instead.
    if (isServerGenerationCurrent(generation)) console.warn('File deletion failed:', error);
  }
};

export interface StorageStats {
  totalFiles: number;
  totalSize: number;
  usage: number;
  quota: number;
  usagePercentage: number;
  byBookHash: Array<{
    bookHash: string | null;
    fileCount: number;
    totalSize: number;
  }>;
}

export const getStorageStats = async (): Promise<StorageStats> => {
  try {
    const response = await fetchWithAuth(getStorageApiEndpoint('stats'), {
      method: 'GET',
    });

    return await response.json();
  } catch (error) {
    console.error('Get storage stats failed:', error);
    throw new Error('Get storage stats failed');
  }
};

export interface FileRecord {
  file_key: string;
  file_size: number;
  book_hash: string | null;
  replica_kind: string | null;
  replica_id: string | null;
  created_at: string;
  updated_at: string | null;
}

export interface ListFilesParams {
  page?: number;
  pageSize?: number;
  sortBy?: 'created_at' | 'updated_at' | 'file_size' | 'file_key';
  sortOrder?: 'asc' | 'desc';
  bookHash?: string;
  search?: string;
}

interface ListFilesResponse {
  files: FileRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export const listFiles = async (params?: ListFilesParams): Promise<ListFilesResponse> => {
  try {
    const queryParams = new URLSearchParams();

    if (params?.page) queryParams.set('page', params.page.toString());
    if (params?.pageSize) queryParams.set('pageSize', params.pageSize.toString());
    if (params?.sortBy) queryParams.set('sortBy', params.sortBy);
    if (params?.sortOrder) queryParams.set('sortOrder', params.sortOrder);
    if (params?.bookHash) queryParams.set('bookHash', params.bookHash);
    if (params?.search) queryParams.set('search', params.search);

    const listEndpoint = getStorageApiEndpoint('list');
    const url = queryParams.toString() ? `${listEndpoint}?${queryParams.toString()}` : listEndpoint;

    const response = await fetchWithAuth(url, {
      method: 'GET',
    });

    return await response.json();
  } catch (error) {
    console.error('List files failed:', error);
    throw new Error('List files failed');
  }
};

// Every file a listing matches, one page of the route's largest size at a time.
// Sorted by key, which is unique, so no row moves between pages as they load.
export const listAllFiles = async (
  params: Pick<ListFilesParams, 'bookHash' | 'search'>,
): Promise<FileRecord[]> => {
  const generation = getServerGeneration();
  const files = new Map<string, FileRecord>();
  for (let page = 1, totalPages = 1; page <= totalPages; page++) {
    const result = await listFiles({
      ...params,
      page,
      pageSize: 1000,
      sortBy: 'file_key',
      sortOrder: 'asc',
    });
    assertCurrentServer(generation);
    // Each page also carries the rest of its books' files; keep each file once.
    for (const file of result.files ?? []) files.set(file.file_key, file);
    totalPages = result.totalPages ?? 0;
  }
  return [...files.values()];
};

interface PurgeFilesResult {
  success: string[];
  failed: Array<{ fileKey: string; error: string }>;
  deletedCount: number;
  failedCount: number;
}

export const purgeFiles = async (
  filePathsOrKeys: string[],
  isFileKeys = false,
): Promise<PurgeFilesResult> => {
  const generation = getServerGeneration();
  try {
    let fileKeys: string[];

    if (isFileKeys) {
      fileKeys = filePathsOrKeys;
    } else {
      const userId = await getUserID();
      if (!userId) {
        throw new Error('Not authenticated');
      }
      fileKeys = filePathsOrKeys.map((path) => `${userId}/${path}`);
    }

    assertCurrentServer(generation);
    const response = await fetchWithAuth(getStorageApiEndpoint('purge'), {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fileKeys }),
    });

    return await response.json();
  } catch (error) {
    console.error('Purge files failed:', error);
    throw new Error('Purge files failed');
  }
};
