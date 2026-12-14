// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

//! Upload files from disk to a remote server over HTTP.
//!
//! Download files from a remote HTTP server to disk.

use futures_util::TryStreamExt;
use serde::{ser::Serializer, Serialize};
use tauri::{command, ipc::Channel, AppHandle, Manager};
use tauri_plugin_fs::FsExt;
use tokio::{
    fs::File,
    io::{AsyncWriteExt, BufWriter},
};
use tokio_util::codec::{BytesCodec, FramedRead};

use read_progress_stream::ReadProgressStream;

use std::path::{Path, PathBuf};
use std::time::Instant;
use std::{
    collections::{HashMap, HashSet},
    sync::{LazyLock, Mutex},
};

type Result<T> = std::result::Result<T, Error>;

// The TransferStats struct tracks both transfer speed and cumulative transfer progress.
pub struct TransferStats {
    accumulated_chunk_len: usize, // Total length of chunks transferred in the current period
    accumulated_time: u128,       // Total time taken for the transfers in the current period
    pub transfer_speed: u64,      // Calculated transfer speed in bytes per second
    pub total_transferred: u64,   // Cumulative total of all transferred data
    start_time: Instant,          // Time when the current period started
    granularity: u32, // Time period (in milliseconds) over which the transfer speed is calculated
}

impl TransferStats {
    // Initializes a new TransferStats instance with the specified granularity.
    pub fn start(granularity: u32) -> Self {
        Self {
            accumulated_chunk_len: 0,
            accumulated_time: 0,
            transfer_speed: 0,
            total_transferred: 0,
            start_time: Instant::now(),
            granularity,
        }
    }
    // Records the transfer of a data chunk and updates both transfer speed and total progress.
    pub fn record_chunk_transfer(&mut self, chunk_len: usize) {
        let now = Instant::now();
        let it_took = now.duration_since(self.start_time).as_millis();
        self.accumulated_chunk_len += chunk_len;
        self.total_transferred += chunk_len as u64;
        self.accumulated_time += it_took;

        // Calculate transfer speed if accumulated time exceeds granularity.
        if self.accumulated_time >= self.granularity as u128 {
            self.transfer_speed =
                (self.accumulated_chunk_len as u128 / self.accumulated_time * 1024) as u64;
            self.accumulated_chunk_len = 0;
            self.accumulated_time = 0;
        }

        // Reset the start time for the next period.
        self.start_time = now;
    }
}

// Provides a default implementation for TransferStats with a granularity of 500 milliseconds.
impl Default for TransferStats {
    fn default() -> Self {
        Self::start(500) // Default granularity is 500 ms
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Request(#[from] reqwest::Error),
    #[error("{0}")]
    ContentLength(String),
    #[error("Unexpected Content-Encoding in file download")]
    ContentEncoding,
    #[error("request failed with status code {0}: {1}")]
    HttpErrorCode(u16, String),
    #[error("permission denied: path not in filesystem scope: {0}")]
    Forbidden(String),
}

/// Reject paths the webview must not be allowed to target: relative paths and
/// any `..` parent-directory traversal. `fs_scope().is_allowed` is a glob match,
/// so a `..` segment could otherwise escape an allowed prefix.
fn has_disallowed_components(file_path: &str) -> bool {
    let path = std::path::Path::new(file_path);
    !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
}

/// Resolve existing ancestors too, so a new download beneath a symlink is
/// checked against the directory where it will actually be written.
fn resolve_path(path: &Path) -> std::io::Result<PathBuf> {
    let mut ancestor = path;
    let mut missing = Vec::new();
    loop {
        match std::fs::symlink_metadata(ancestor) {
            Ok(_) => {
                let mut resolved = std::fs::canonicalize(ancestor)?;
                for name in missing.iter().rev() {
                    resolved.push(name);
                }
                return Ok(resolved);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = ancestor.file_name() else {
                    return Err(error);
                };
                missing.push(name.to_os_string());
                let Some(parent) = ancestor.parent() else {
                    return Err(error);
                };
                ancestor = parent;
            }
            Err(error) => return Err(error),
        }
    }
}

fn is_within_app_storage(file_path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| file_path.starts_with(root))
}

/// A custom data location keeps every file beneath a folder named `Readest`,
/// which the `**/Readest/**/*` fs capability already grants to the fs plugin.
/// Match a whole path component so `Readest-agent.plist` stays foreign.
fn is_within_data_dir(file_path: &Path) -> bool {
    file_path.components().any(|c| c.as_os_str() == "Readest")
}

/// Refuse `..` before resolving, so neither traversal nor a symlink can carry
/// a path out of the folder its spelling names.
fn resolve_request(file_path: &str) -> std::result::Result<PathBuf, Error> {
    if has_disallowed_components(file_path) {
        return Err(Error::Forbidden(file_path.to_string()));
    }
    Ok(resolve_path(Path::new(file_path))?)
}

/// Authorize the resolved path against user grants or real application roots.
/// Callers use the returned path for I/O, never the untrusted spelling.
pub(crate) fn ensure_path_allowed<R: tauri::Runtime>(
    app: &AppHandle<R>,
    file_path: &str,
) -> std::result::Result<PathBuf, Error> {
    let resolved = resolve_request(file_path)?;
    let scope = app.fs_scope();
    if scope.is_forbidden(&resolved) {
        return Err(Error::Forbidden(file_path.to_string()));
    }
    let roots: Vec<PathBuf> = [
        app.path().app_data_dir(),
        app.path().app_local_data_dir(),
        app.path().app_config_dir(),
        app.path().app_cache_dir(),
    ]
    .into_iter()
    .filter_map(|root| root.ok().and_then(|root| resolve_path(&root).ok()))
    .collect();
    if scope.is_allowed(&resolved)
        || is_within_app_storage(&resolved, &roots)
        || is_within_data_dir(&resolved)
    {
        return Ok(resolved);
    }
    Err(Error::Forbidden(file_path.to_string()))
}

impl Serialize for Error {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(self.to_string().as_ref())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressPayload {
    progress: u64,
    total: u64,
    transfer_speed: u64,
}

fn request(
    client: &reqwest::Client,
    url: &str,
    body: Option<&String>,
    headers: &HashMap<String, String>,
) -> reqwest::RequestBuilder {
    let mut request = match body {
        Some(body) => client.post(url).body(body.clone()),
        None => client.get(url),
    };
    for (key, value) in headers {
        request = request.header(key, value);
    }
    request
}

/// Sends a request through `client`. With `verified` (the request accepts
/// invalid certificates and `client` follows no redirects), redirects are
/// followed here hop by hop: hops within the origin stay on `client`, and the
/// first hop to another origin continues on the verified client without
/// credentials, as reqwest does for any cross-host redirect.
async fn send(
    client: &reqwest::Client,
    verified: Option<&reqwest::Client>,
    url: &str,
    body: Option<&String>,
    headers: &HashMap<String, String>,
) -> Result<reqwest::Response> {
    use reqwest::StatusCode;

    let Some(verified) = verified else {
        return Ok(request(client, url, body, headers).send().await?);
    };
    let start = reqwest::Url::parse(url).map_err(|e| Error::ContentLength(e.to_string()))?;
    let mut url = start.clone();
    // A request is a POST exactly when it carries a body (see `request`).
    let mut body = body;
    for _ in 0..=10 {
        let response = request(client, url.as_str(), body, headers).send().await?;
        let status = response.status();
        if !matches!(
            status,
            StatusCode::MOVED_PERMANENTLY
                | StatusCode::FOUND
                | StatusCode::SEE_OTHER
                | StatusCode::TEMPORARY_REDIRECT
                | StatusCode::PERMANENT_REDIRECT
        ) {
            return Ok(response);
        }
        let Some(next) = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|location| location.to_str().ok())
            .and_then(|location| url.join(location).ok())
        else {
            return Ok(response);
        };
        if !matches!(
            status,
            StatusCode::TEMPORARY_REDIRECT | StatusCode::PERMANENT_REDIRECT
        ) {
            body = None;
        }
        url = next;
        if url.origin() != start.origin() {
            let headers: HashMap<String, String> = headers
                .iter()
                .filter(|(key, _)| {
                    !["authorization", "cookie", "proxy-authorization"]
                        .iter()
                        .any(|name| key.eq_ignore_ascii_case(name))
                })
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            return Ok(request(verified, url.as_str(), body, &headers)
                .send()
                .await?);
        }
    }
    Err(Error::ContentLength("too many redirects".into()))
}

// A download remains active through JS's server check and rename. A WebView
// owns the native resource after the transfer, so losing it also drops the reservation.
static ACTIVE_STAGES: LazyLock<Mutex<HashSet<uuid::Uuid>>> = LazyLock::new(Mutex::default);

struct StagedDownload(uuid::Uuid);

impl tauri::Resource for StagedDownload {}

impl Drop for StagedDownload {
    fn drop(&mut self) {
        ACTIVE_STAGES.lock().unwrap().remove(&self.0);
    }
}

fn stage_id(path: &Path) -> Option<uuid::Uuid> {
    let name = path
        .file_name()?
        .to_str()?
        .strip_prefix(".readest-")?
        .strip_suffix(".part")?;
    let id = uuid::Uuid::try_parse(name).ok()?;
    (name == id.hyphenated().to_string()).then_some(id)
}

impl StagedDownload {
    fn begin(path: &Path, allowed: impl Fn(&Path) -> bool) -> Result<Self> {
        let id = stage_id(path).ok_or_else(|| Error::Forbidden(path.display().to_string()))?;
        if !ACTIVE_STAGES.lock().unwrap().insert(id) {
            return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists).into());
        }
        let stage = Self(id);
        if let Some(dir) = path.parent() {
            if let Err(error) = Self::reclaim(dir, allowed) {
                log::warn!("Could not clean up abandoned cloud downloads: {error}");
            }
        }
        Ok(stage)
    }

    fn reclaim(dir: &Path, allowed: impl Fn(&Path) -> bool) -> std::io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let Some(id) = stage_id(&path) else { continue };
            if !entry.file_type()?.is_file() || !allowed(&path) {
                continue;
            }
            let active = ACTIVE_STAGES.lock().unwrap();
            if !active.contains(&id) {
                if let Err(error) = std::fs::remove_file(&path) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        log::warn!("Could not remove abandoned cloud download: {error}");
                    }
                }
            }
        }
        Ok(())
    }
}

#[derive(Serialize)]
pub struct DownloadResult {
    headers: HashMap<String, String>,
    stage: Option<tauri::ResourceId>,
}

#[command]
#[allow(clippy::too_many_arguments)] // Tauri command surface mirrors the JS caller's options.
pub async fn download_file<R: tauri::Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    staged: Option<bool>,
    url: &str,
    file_path: &str,
    headers: HashMap<String, String>,
    body: Option<String>,
    single_threaded: Option<bool>,
    skip_ssl_verification: Option<bool>,
    on_progress: Channel<ProgressPayload>,
) -> Result<DownloadResult> {
    let allowed_path = ensure_path_allowed(&app, file_path)?;
    let stage = if staged.unwrap_or(false) {
        Some(StagedDownload::begin(&allowed_path, |path| {
            path.to_str().is_some_and(|s| {
                ensure_path_allowed(&app, s).is_ok_and(|resolved| resolved == path)
            })
        })?)
    } else {
        None
    };
    let headers = download_to_path(
        url,
        &allowed_path,
        headers,
        body,
        single_threaded,
        skip_ssl_verification,
        on_progress,
    )
    .await?;
    Ok(DownloadResult {
        headers,
        stage: stage.map(|stage| webview.resources_table().add(stage)),
    })
}

fn check_content_encoding(response: &reqwest::Response) -> Result<()> {
    if response
        .headers()
        .get_all(reqwest::header::CONTENT_ENCODING)
        .iter()
        .any(|value| !value.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        return Err(Error::ContentEncoding);
    }
    Ok(())
}

async fn read_range(
    mut response: reqwest::Response,
    start: u64,
    end: u64,
    total: Option<u64>,
) -> Result<Vec<u8>> {
    if response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(Error::HttpErrorCode(
            response.status().as_u16(),
            "expected partial content".into(),
        ));
    }
    check_content_encoding(&response)?;
    let expected = match total {
        Some(total) => format!("bytes {start}-{end}/{total}"),
        None => format!("bytes {start}-{end}/*"),
    };
    if !response
        .headers()
        .get("content-range")
        .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(expected.as_bytes()))
    {
        return Err(Error::ContentLength(format!(
            "Expected Content-Range: {expected}"
        )));
    }
    let length = (end - start + 1) as usize;
    let mut bytes = Vec::with_capacity(length);
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > length - bytes.len() {
            return Err(Error::ContentLength(format!(
                "Too many bytes for {expected}"
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.len() != length {
        return Err(Error::ContentLength(format!("Wrong length for {expected}")));
    }
    Ok(bytes)
}

async fn download_to_path(
    url: &str,
    file_path: &Path,
    mut headers: HashMap<String, String>,
    body: Option<String>,
    single_threaded: Option<bool>,
    skip_ssl_verification: Option<bool>,
    on_progress: Channel<ProgressPayload>,
) -> Result<HashMap<String, String>> {
    use futures::stream::{self, StreamExt};
    use reqwest::StatusCode;
    use std::cmp::min;
    use tokio::io::AsyncSeekExt;

    const PART_SIZE: u64 = 1024 * 1024;

    let relaxed = skip_ssl_verification.unwrap_or(false);
    let mut builder = reqwest::ClientBuilder::new()
        .danger_accept_invalid_certs(relaxed)
        .danger_accept_invalid_hostnames(relaxed);
    let mut verified = None;
    if relaxed {
        builder = builder.redirect(reqwest::redirect::Policy::none());
        verified = Some(reqwest::Client::new());
    }
    let client = builder.build()?;
    // All byte offsets and lengths must refer to the original file representation.
    headers.retain(|key, _| {
        !key.eq_ignore_ascii_case("accept-encoding") && !key.eq_ignore_ascii_case("range")
    });
    headers.insert("Accept-Encoding".into(), "identity".into());

    let full_download = async {
        let response = send(&client, verified.as_ref(), url, body.as_ref(), &headers).await?;
        if response.status() != StatusCode::OK {
            return Err(Error::HttpErrorCode(
                response.status().as_u16(),
                if response.status().is_success() {
                    "expected a complete file".into()
                } else {
                    response.text().await.unwrap_or_default()
                },
            ));
        }
        check_content_encoding(&response)?;

        let mut resp_headers = HashMap::new();
        for (key, value) in response.headers().iter() {
            if let Ok(val_str) = value.to_str() {
                resp_headers.insert(key.to_string(), val_str.to_string());
            }
        }

        let expected = response.content_length();
        let total = expected.unwrap_or(0);
        let mut file = BufWriter::new(File::create(file_path).await?);
        let mut stream = response.bytes_stream();

        let mut stats = TransferStats::default();
        while let Some(chunk) = stream.try_next().await? {
            file.write_all(&chunk).await?;
            stats.record_chunk_transfer(chunk.len());
            let _ = on_progress.send(ProgressPayload {
                progress: stats.total_transferred,
                total,
                transfer_speed: stats.transfer_speed,
            });
        }
        file.flush().await?;
        if expected.is_some_and(|length| length != stats.total_transferred) {
            return Err(Error::ContentLength("Incomplete download".into()));
        }

        Ok(resp_headers)
    };

    if single_threaded.unwrap_or(false) || body.is_some() {
        return full_download.await;
    }

    // Check if server supports range requests
    let mut range_headers = headers.clone();
    range_headers.insert("Range".into(), "bytes=0-0".into());
    let range_resp = send(&client, verified.as_ref(), url, None, &range_headers).await?;
    match range_resp.status() {
        // Some servers ignore Range, others reject it. Retry only the probe, never a failed part.
        StatusCode::OK
        | StatusCode::BAD_REQUEST
        | StatusCode::RANGE_NOT_SATISFIABLE
        | StatusCode::NOT_IMPLEMENTED => return full_download.await,
        StatusCode::PARTIAL_CONTENT => {}
        status => {
            return Err(Error::HttpErrorCode(
                status.as_u16(),
                range_resp.text().await.unwrap_or_default(),
            ));
        }
    }

    let total = match range_resp
        .headers()
        .get("content-range")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split_once('/'))
    {
        Some((_, "*")) => None,
        Some((_, len)) => Some(
            len.parse::<u64>()
                .ok()
                .filter(|len| *len > 0)
                .ok_or_else(|| Error::ContentLength("Invalid Content-Range".into()))?,
        ),
        None => return Err(Error::ContentLength("Invalid Content-Range".into())),
    };
    let resp_headers = range_resp
        .headers()
        .iter()
        .filter_map(|(key, value)| Some((key.to_string(), value.to_str().ok()?.to_owned())))
        .collect();
    read_range(range_resp, 0, 0, total).await?;
    let Some(total) = total else {
        return full_download.await;
    };

    // Multi-part download with range access
    let part_count = total.div_ceil(PART_SIZE);
    let file = File::create(file_path).await?;
    file.set_len(total).await?;

    let file = tokio::sync::Mutex::new(file);
    let progress = tokio::sync::Mutex::new(TransferStats::default());

    stream::iter(0..part_count)
        .map(Ok::<_, Error>)
        .try_for_each_concurrent(8, |i| {
            let mut headers = headers.clone();
            let client = &client;
            let verified = verified.as_ref();
            let file = &file;
            let progress = &progress;
            let on_progress = &on_progress;
            async move {
                let start = i * PART_SIZE;
                let end = min(start + PART_SIZE - 1, total - 1);
                headers.insert("Range".into(), format!("bytes={start}-{end}"));
                let resp = send(client, verified, url, None, &headers).await?;
                let bytes = read_range(resp, start, end, Some(total)).await?;
                {
                    let mut f = file.lock().await;
                    f.seek(std::io::SeekFrom::Start(start)).await?;
                    f.write_all(&bytes).await?;
                }
                let mut stat = progress.lock().await;
                stat.record_chunk_transfer(bytes.len());
                let _ = on_progress.send(ProgressPayload {
                    progress: stat.total_transferred,
                    total,
                    transfer_speed: stat.transfer_speed,
                });
                Ok(())
            }
        })
        .await?;
    file.into_inner().flush().await?;

    Ok(resp_headers)
}

#[command]
pub async fn upload_file<R: tauri::Runtime>(
    app: AppHandle<R>,
    url: &str,
    file_path: &str,
    method: &str,
    headers: HashMap<String, String>,
    on_progress: Channel<ProgressPayload>,
) -> Result<String> {
    let allowed_path = ensure_path_allowed(&app, file_path)?;
    let file_path = allowed_path.as_path();

    let file = File::open(file_path).await?;
    let file_len = file.metadata().await.unwrap().len();

    let client = reqwest::Client::new();
    let mut request = match method.to_uppercase().as_str() {
        "POST" => client.post(url),
        "PUT" => client.put(url),
        _ => return Err(Error::ContentLength("Invalid HTTP method".into())),
    };

    request = request
        .header(reqwest::header::CONTENT_LENGTH, file_len)
        .body(file_to_body(on_progress.clone(), file, file_len));

    for (key, value) in headers {
        request = request.header(&key, value);
    }

    let response = request.send().await?;
    if response.status().is_success() {
        response.text().await.map_err(Into::into)
    } else {
        Err(Error::HttpErrorCode(
            response.status().as_u16(),
            response.text().await.unwrap_or_default(),
        ))
    }
}

fn file_to_body(channel: Channel<ProgressPayload>, file: File, file_len: u64) -> reqwest::Body {
    let stream = FramedRead::new(file, BytesCodec::new()).map_ok(|r| r.freeze());

    let mut stats = TransferStats::default();
    reqwest::Body::wrap_stream(ReadProgressStream::new(
        stream,
        Box::new(move |progress_chunk, _progress_total| {
            stats.record_chunk_transfer(progress_chunk as usize);
            let _ = channel.send(ProgressPayload {
                progress: stats.total_transferred,
                total: file_len,
                transfer_speed: stats.transfer_speed,
            });
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::{
        has_disallowed_components, is_within_app_storage, is_within_data_dir, resolve_path,
        resolve_request, send,
    };
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn data_dir_authorizes_custom_library_locations() {
        // Custom data locations always keep their files beneath a `Readest`
        // folder (#6383): iCloud Drive, Android shared storage, portable Windows.
        for path in [
            "/Users/x/Library/Mobile Documents/com~apple~CloudDocs/Resources/Readest/Readest/Books/h/book.epub",
            "/storage/emulated/0/Books/Readest/Readest/Books/h/book.epub",
            "/Users/x/Apps/Readest-portable/Readest/Books/h/book.epub",
            "/Users/x/Readest",
        ] {
            assert!(is_within_data_dir(Path::new(path)), "{path}");
        }
        for path in [
            "/Users/x/Library/LaunchAgents/Readest-agent.plist",
            "/Users/x/Apps/Readest-portable/secrets.txt",
            "/Users/x/.ssh/id_rsa",
        ] {
            assert!(!is_within_data_dir(Path::new(path)), "{path}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn data_dir_does_not_authorize_escapes_from_a_readest_folder() {
        let temp = std::env::temp_dir().join(format!("readest-data-dir-{}", std::process::id()));
        let data = temp.join("Readest");
        let secret = temp.join("secret");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&secret).unwrap();
        std::fs::write(secret.join("key"), b"secret").unwrap();
        std::os::unix::fs::symlink(&secret, data.join("escape")).unwrap();
        let allowed = |path: &Path| {
            resolve_request(path.to_str().unwrap()).is_ok_and(|p| is_within_data_dir(&p))
        };
        // `..` is refused before resolution, existing or not.
        assert!(!allowed(&data.join("../secret/key")));
        assert!(!allowed(&data.join("Books/../../secret/key")));
        // A symlink is judged by where it lands, for reads and new downloads.
        assert!(!allowed(&data.join("escape/key")));
        assert!(!allowed(&data.join("escape/new/file.epub")));
        assert!(allowed(&data.join("Books/new.epub")));
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn app_storage_does_not_authorize_brand_names_in_foreign_paths() {
        let roots = [PathBuf::from(
            "/Users/victim/Library/Application Support/com.bilingify.readest",
        )];
        for path in [
            "/Users/victim/Library/LaunchAgents/Readest-agent.plist",
            "/Users/victim/Documents/com.bilingify.readest-secrets.txt",
            "/Users/victim/Library/Application Support/com.bilingify.readest-other/file",
        ] {
            assert!(!is_within_app_storage(Path::new(path), &roots));
        }
        assert!(is_within_app_storage(
            Path::new("/Users/victim/Library/Application Support/com.bilingify.readest/Readest/Books/book.epub"),
            &roots,
        ));
    }

    #[cfg(unix)]
    #[test]
    fn resolves_symlinks_before_authorizing_new_downloads() {
        let temp = std::env::temp_dir().join(format!("readest-path-scope-{}", std::process::id()));
        let app = temp.join("app");
        let outside = temp.join("outside");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, app.join("escape")).unwrap();
        let roots = [std::fs::canonicalize(&app).unwrap()];
        let target = resolve_path(&app.join("escape/new/file.epub")).unwrap();
        assert!(!is_within_app_storage(&target, &roots));
        assert!(is_within_app_storage(
            &resolve_path(&app.join("Books/new.epub")).unwrap(),
            &roots
        ));
        std::os::unix::fs::symlink(temp.join("missing"), app.join("dangling")).unwrap();
        assert!(resolve_path(&app.join("dangling/file.epub")).is_err());
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn rejects_relative_and_traversal_paths() {
        // Relative paths can't be reasoned about against an absolute scope.
        assert!(has_disallowed_components("relative/file.epub"));
        assert!(has_disallowed_components("file.epub"));
        // `..` traversal, whether the path is relative or absolute.
        assert!(has_disallowed_components("foo/../bar"));
        assert!(has_disallowed_components(
            "/home/user/Readest/../../.ssh/id_rsa"
        ));
    }

    #[cfg(unix)]
    #[test]
    fn accepts_plain_absolute_paths() {
        assert!(!has_disallowed_components(
            "/Users/x/Library/Caches/app/book.epub"
        ));
        assert!(!has_disallowed_components("/Users/x/Readest/Books/h.epub"));
    }

    #[cfg(windows)]
    #[test]
    fn accepts_plain_absolute_paths_windows() {
        assert!(!has_disallowed_components(
            "C:\\Users\\x\\AppData\\Roaming\\Readest\\Books\\h.epub"
        ));
    }

    /// Serves one response per connection on 127.0.0.1 and returns the
    /// requests it received, lowercased.
    async fn serve<B: AsRef<[u8]> + Send + 'static>(
        responses: impl FnOnce(u16) -> Vec<B> + Send + 'static,
    ) -> (u16, tokio::task::JoinHandle<Vec<String>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for response in responses(port) {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut bytes = vec![0; 4096];
                let count = stream.read(&mut bytes).await.unwrap();
                requests.push(String::from_utf8_lossy(&bytes[..count]).to_lowercase());
                stream.write_all(response.as_ref()).await.unwrap();
            }
            requests
        });
        (port, server)
    }

    #[test]
    fn retry_reclaims_only_abandoned_stages_across_webviews() {
        let dir = std::env::temp_dir().join(format!("readest-retry-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let stage = || dir.join(format!(".readest-{}.part", uuid::Uuid::new_v4()));
        let active = stage();
        let orphan = stage();
        let denied = stage();
        let folder = stage();
        let unrelated = [
            dir.join("cover.png"),
            dir.join("book.part"),
            dir.join(".readest-custom.part"),
            denied.clone(),
        ];
        let mut first_window = tauri::ResourceTable::default();
        first_window.add(super::StagedDownload::begin(&active, |_| true).unwrap());
        std::fs::create_dir(&folder).unwrap();
        for path in unrelated.iter().chain([&active, &orphan]) {
            std::fs::write(path, b"book").unwrap();
        }
        let retry = stage();
        let _second_window = super::StagedDownload::begin(&retry, |path| path != denied).unwrap();
        assert!(!orphan.exists(), "abandoned download survived retry");
        assert!(active.exists(), "removed a download waiting for rename");
        drop(first_window);
        let _third_window = super::StagedDownload::begin(&stage(), |path| path != denied).unwrap();
        assert!(!active.exists(), "destroyed webview retained its stage");
        assert!(folder.is_dir());
        for path in unrelated {
            assert_eq!(std::fs::read(path).unwrap(), b"book");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    const PROBE: &str = "HTTP/1.1 206 Partial Content\r\nAccept-Ranges: bytes\r\nContent-Range: bytes 0-0/4\r\nContent-Length: 1\r\nConnection: close\r\n\r\nb";

    async fn download<B: AsRef<[u8]> + Send + 'static>(
        responses: Vec<B>,
    ) -> super::Result<Vec<u8>> {
        let (port, server) = serve(move |_| responses).await;
        let result = download_from(port).await;
        server.abort();
        result
    }

    async fn download_from(port: u16) -> super::Result<Vec<u8>> {
        let path = std::env::temp_dir().join(format!("readest-range-{}", uuid::Uuid::new_v4()));
        let result = super::download_to_path(
            &format!("http://127.0.0.1:{port}/book"),
            &path,
            HashMap::new(),
            None,
            None,
            None,
            tauri::ipc::Channel::new(|_| Ok(())),
        )
        .await;
        let bytes = std::fs::read(&path);
        if bytes.is_ok() {
            std::fs::remove_file(path).unwrap();
        }
        result?;
        Ok(bytes?)
    }

    fn part(range: &str, len: u64, body: &str) -> String {
        format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {range}\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n{body}")
    }

    fn empty_response(status: &str) -> String {
        format!("HTTP/1.1 {status}\r\nConnection: close\r\n\r\n")
    }

    #[tokio::test]
    async fn retries_a_rejected_range_probe_once_without_range() {
        for status in [
            "416 Range Not Satisfiable",
            "400 Bad Request",
            "501 Not Implemented",
        ] {
            let (port, server) =
                serve(move |_| vec![empty_response(status), BOOK.to_owned()]).await;
            let result = download_from(port).await;
            assert_eq!(result.unwrap(), b"book", "probe returned {status}");
            let requests = server.await.unwrap();
            assert!(requests[0].contains("\r\nrange: bytes=0-0\r\n"));
            assert!(requests[1].starts_with("get /book "));
            assert!(!requests[1].contains("\r\nrange:"));
        }
    }

    #[tokio::test]
    async fn validates_unknown_length_probe_before_full_download() {
        for invalid in [
            part("0-0/*", 1, ""),
            part("0-0/*", 2, "bo"),
            part("1-1/*", 1, "o"),
            part("0-0/0", 1, "b"),
            part("0-0/invalid", 1, "b"),
        ] {
            assert!(download(vec![invalid, BOOK.to_owned()]).await.is_err());
        }
        assert_eq!(
            download(vec![part("0-0/*", 1, "b"), BOOK.to_owned()])
                .await
                .unwrap(),
            b"book"
        );
    }

    #[tokio::test]
    async fn failed_full_download_after_rejected_range_is_not_retried() {
        let rejected = empty_response("416 Range Not Satisfiable");
        assert!(matches!(
            download(vec![
                rejected.clone(),
                empty_response("403 Forbidden"),
                BOOK.to_owned()
            ])
            .await,
            Err(super::Error::HttpErrorCode(403, _))
        ));
        for invalid in [
            part("0-1/4", 2, "bo"),
            BOOK.trim_end_matches('k').to_owned(),
        ] {
            assert!(download(vec![rejected.clone(), invalid, BOOK.to_owned()])
                .await
                .is_err());
        }
    }

    #[tokio::test]
    async fn no_content_is_neither_a_probe_nor_a_file() {
        let empty = empty_response("204 No Content");
        for responses in [
            vec![empty.clone(), empty.clone()],
            vec![empty.clone(), BOOK.to_owned()],
            vec![BOOK.to_owned(), empty],
        ] {
            assert!(download(responses).await.is_err());
        }
    }

    #[tokio::test]
    async fn requests_identity_across_redirects_for_full_and_partial_downloads() {
        for (probe, file) in [(BOOK, BOOK.to_owned()), (PROBE, part("0-3/4", 4, "book"))] {
            let (port, server) = serve(move |_| {
                let moved = redirect("302 Found", "/cdn/book");
                vec![moved.clone(), probe.to_owned(), moved, file]
            })
            .await;
            assert_eq!(download_from(port).await.unwrap(), b"book");
            for request in server.await.unwrap() {
                assert!(
                    request.contains("\r\naccept-encoding: identity\r\n"),
                    "{request}"
                );
            }
        }
    }

    #[tokio::test]
    async fn refuses_encoded_full_and_partial_downloads() {
        // gzip compressed "book", including the gzip header and trailer.
        let gzip = b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x02\xffK\xca\xcf\xcf\x06\x00\x31\xa3\xe5\xcb\x04\x00\x00\x00";
        let encoded = |status: &str| {
            let mut response = format!("HTTP/1.1 {status}\r\nContent-Encoding: gzip\r\nContent-Length: 24\r\nConnection: close\r\n\r\n").into_bytes();
            response.extend_from_slice(gzip);
            response
        };
        let full = encoded("200 OK");
        let partial = encoded("206 Partial Content\r\nContent-Range: bytes 0-23/24");
        let probe = part("0-0/24", 1, "\x1f");
        let encoded_probe =
            probe.replace("Content-Range:", "Content-Encoding: gzip\r\nContent-Range:");
        for responses in [
            vec![BOOK.as_bytes().to_vec(), full],
            vec![probe.into_bytes(), partial],
            vec![
                encoded_probe.into_bytes(),
                part("0-23/24", 24, &"x".repeat(24)).into_bytes(),
            ],
        ] {
            assert!(download(responses).await.is_err());
        }
    }

    #[tokio::test]
    async fn verifies_both_ranges_before_publishing_a_multipart_file() {
        let first = "b".repeat(1_048_576);
        for broken in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let large_part = part("0-1048575/1048579", 1_048_576, &first);
            let server = tokio::spawn(async move {
                for _ in 0..3 {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    let mut bytes = [0; 4096];
                    let count = stream.read(&mut bytes).await.unwrap();
                    let request = String::from_utf8_lossy(&bytes[..count]).to_lowercase();
                    let response = if request.contains("range: bytes=0-0\r\n") {
                        part("0-0/1048579", 1, "b")
                    } else if request.contains("range: bytes=1048576-1048578\r\n") {
                        if broken {
                            part("1048576-1048578/1048579", 2, "en")
                        } else {
                            part("1048576-1048578/1048579", 3, "end")
                        }
                    } else {
                        assert!(request.contains("range: bytes=0-1048575\r\n"));
                        large_part.clone()
                    };
                    // A short final range can cause the client to close the other connection.
                    let _ = stream.write_all(response.as_bytes()).await;
                }
            });
            let result = download_from(port).await;
            server.await.unwrap();
            if broken {
                assert!(result.is_err());
            } else {
                assert!(result.unwrap() == format!("{first}end").as_bytes());
            }
        }
    }

    #[tokio::test]
    async fn failed_range_cannot_publish_a_preallocated_file() {
        for response in [
            "HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned(),
            BOOK.to_string(),
            part("0-3/4", 4, "bo"),
            part("0-3/4", 2, "bo"),
            part("0-3/4", 5, "books"),
            part("1-4/5", 4, "book"),
            String::new(),
        ] {
            let result = download(vec![PROBE.to_owned(), response.clone(), BOOK.to_owned()]).await;
            assert!(result.is_err(), "accepted {response:?} as {result:?}");
        }
    }

    #[tokio::test]
    async fn failed_range_probe_is_not_retried_as_a_full_download() {
        for status in ["403 Forbidden", "503 Service Unavailable"] {
            let error =
                format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            assert!(download(vec![error, BOOK.to_owned()]).await.is_err());
        }
    }

    #[tokio::test]
    async fn rejects_truncated_probes_and_partial_responses_to_full_requests() {
        let truncated = PROBE.trim_end_matches('b').to_owned();
        assert!(download(vec![truncated, part("0-3/4", 4, "book")])
            .await
            .is_err());
        assert!(download(vec![BOOK.to_owned(), part("0-1/4", 2, "bo")])
            .await
            .is_err());
    }

    #[tokio::test]
    async fn downloads_complete_ranges_and_servers_without_range_support() {
        assert_eq!(
            download(vec![PROBE.to_owned(), part("0-3/4", 4, "book")])
                .await
                .unwrap(),
            b"book"
        );
        assert_eq!(
            download(vec![BOOK.to_owned(), BOOK.to_owned()])
                .await
                .unwrap(),
            b"book"
        );
    }

    fn redirect(status: &str, location: &str) -> String {
        format!("HTTP/1.1 {status}\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    }

    const BOOK: &str = "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbook";

    /// The download's relaxed and verified clients, told apart by user agent,
    /// with books.example.org and cdn.example.org both on the test server.
    fn clients(port: u16) -> (reqwest::Client, reqwest::Client) {
        let client = |agent: &str| {
            reqwest::Client::builder()
                .resolve("books.example.org", ([127, 0, 0, 1], port).into())
                .resolve("cdn.example.org", ([127, 0, 0, 1], port).into())
                .no_proxy()
                .user_agent(agent)
        };
        (
            client("relaxed")
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
            client("verified").build().unwrap(),
        )
    }

    #[tokio::test]
    async fn relaxed_download_verifies_a_redirect_to_another_origin() {
        let (port, server) = serve(|port| {
            vec![
                redirect("302 Found", "/moved"),
                redirect("302 Found", &format!("http://cdn.example.org:{port}/book")),
                BOOK.to_string(),
            ]
        })
        .await;
        let url = format!("http://books.example.org:{port}/get");
        let (relaxed, verified) = clients(port);
        let headers = HashMap::from([
            ("Authorization".to_string(), "Basic dTpw".to_string()),
            ("X-Device".to_string(), "reader".to_string()),
        ]);

        let response = send(&relaxed, Some(&verified), &url, None, &headers)
            .await
            .unwrap();

        assert_eq!(response.text().await.unwrap(), "book");
        let requests = server.await.unwrap();
        assert!(
            requests[0].starts_with("get /get ") && requests[0].contains("user-agent: relaxed")
        );
        assert!(
            requests[1].starts_with("get /moved ") && requests[1].contains("user-agent: relaxed")
        );
        assert!(requests[2].starts_with("get /book "));
        assert!(
            requests[2].contains("user-agent: verified"),
            "{}",
            requests[2]
        );
        assert!(!requests[2].contains("authorization:"));
        assert!(requests[2].contains("x-device: reader"));
    }

    #[tokio::test]
    async fn relaxed_download_keeps_a_post_turned_get_across_origins() {
        let (port, server) = serve(|port| {
            vec![
                redirect("303 See Other", "/done"),
                redirect(
                    "307 Temporary Redirect",
                    &format!("http://cdn.example.org:{port}/book"),
                ),
                BOOK.to_string(),
            ]
        })
        .await;
        let url = format!("http://books.example.org:{port}/export");
        let (relaxed, verified) = clients(port);
        let body = "{\"token\":\"secret\"}".to_string();

        let response = send(
            &relaxed,
            Some(&verified),
            &url,
            Some(&body),
            &HashMap::new(),
        )
        .await
        .unwrap();

        assert_eq!(response.text().await.unwrap(), "book");
        let requests = server.await.unwrap();
        assert!(requests[0].starts_with("post /export "));
        assert!(requests[1].starts_with("get /done "));
        assert!(requests[2].starts_with("get /book "), "{}", requests[2]);
        assert!(!requests[2].contains("secret"));
    }
}
