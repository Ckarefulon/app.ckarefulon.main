package app.ckarefulon.main;

import android.Manifest;
import android.app.DownloadManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import android.webkit.URLUtil;
import android.webkit.WebView;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 网页下载 / 导出 → 手机「下载」目录。
 *
 * 为什么要自己写：Android WebView 没有下载器，站点里 <a download href="blob:…">
 * 的点击在 WebView 里是**静默失败**的。这个插件提供两条落盘通道：
 *   · saveBegin / saveChunk / saveEnd（分块）← JS 把 blob:/data: 的字节分块传下来
 *   · enqueue / status              ← http(s) 资源交给系统 DownloadManager
 * 目标位置：Android 10+ 走 MediaStore.Downloads（Scoped Storage，无需权限）；
 * Android 9 及以下写公共「下载」目录（需要 WRITE_EXTERNAL_STORAGE，声明了 maxSdk 28，
 * 首次使用时按需申请），被拒绝就退回应用专属目录，至少文件不会丢。
 */
@CapacitorPlugin(
    name = "CkDownload",
    permissions = {
        @Permission(alias = "storage", strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE })
    }
)
public class CkDownloadPlugin extends Plugin {

    private static final String DOWNLOAD_DIR = "Ckarefulon";
    private static final String TAG = "CkDownload";
    private static final Map<String, Sink> SINKS = new ConcurrentHashMap<>();

    /** 一次分块保存的句柄：MediaStore（29+）或普通文件（<29） */
    private static final class Sink {
        final String name;
        final String mime;
        ContentResolver resolver;
        Uri uri;
        OutputStream out;
        File file;
        long size;

        Sink(String name, String mime) {
            this.name = name;
            this.mime = mime;
        }
    }

    /* ============================== 分块保存 ============================== */

    @PluginMethod
    public void saveBegin(PluginCall call) {
        String name = safeName(call.getString("name", "download.bin"));
        String mime = safeMime(call.getString("mime", ""), name);
        if (needsStoragePermission()) {
            call.getData().put("__ckOp", "saveBegin");
            requestPermissionForAlias("storage", call, "storagePermissionCallback");
            return;
        }
        beginSink(call, name, mime);
    }

    private void beginSink(PluginCall call, String name, String mime) {
        execute(() -> {
            try {
                Sink sink = openSink(name, mime);
                String id = UUID.randomUUID().toString();
                SINKS.put(id, sink);
                JSObject ret = new JSObject();
                ret.put("id", id);
                ret.put("name", name);
                call.resolve(ret);
            } catch (Throwable e) {
                call.reject("保存失败：" + msg(e));
            }
        });
    }

    @PluginMethod
    public void saveChunk(PluginCall call) {
        final String id = call.getString("id");
        final Sink sink = takeSink(id);
        if (sink == null) {
            call.reject("保存任务不存在或已结束");
            return;
        }
        final String b64 = call.getString("base64", "");
        execute(() -> {
            try {
                byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
                synchronized (sink) {
                    if (sink.out == null) throw new IllegalStateException("保存任务已关闭");
                    sink.out.write(bytes);
                    sink.size += bytes.length;
                }
                call.resolve();
            } catch (Throwable e) {
                // 单块失败：整条保存链已经废了，清理掉句柄并让 JS 走 saveAbort 同一路径
                SINKS.remove(id);
                closeQuietly(sink);
                call.reject("写入失败：" + msg(e));
            }
        });
    }

    @PluginMethod
    public void saveEnd(PluginCall call) {
        String id = call.getString("id");
        final Sink sink = id == null ? null : SINKS.remove(id);
        if (sink == null) {
            call.reject("保存任务不存在或已结束");
            return;
        }
        execute(() -> {
            try {
                JSObject ret = finishSink(sink);
                call.resolve(ret);
            } catch (Throwable e) {
                discardSink(sink);
                call.reject("保存失败：" + msg(e));
            }
        });
    }

    @PluginMethod
    public void saveAbort(PluginCall call) {
        String id = call.getString("id");
        Sink sink = id == null ? null : SINKS.remove(id);
        if (sink != null) {
            execute(() -> discardSink(sink));
        }
        call.resolve();
    }

    private Sink takeSink(String id) {
        return id == null ? null : SINKS.get(id);
    }

    private Sink openSink(String name, String mime) throws Exception {
        Sink sink = new Sink(name, mime);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver cr = getContext().getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, name);
            values.put(MediaStore.Downloads.MIME_TYPE, mime);
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + DOWNLOAD_DIR);
            values.put(MediaStore.Downloads.IS_PENDING, 1);
            Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new Exception("无法在「下载」目录创建文件（MediaStore 拒绝）");
            OutputStream out = cr.openOutputStream(uri);
            if (out == null) {
                cr.delete(uri, null, null);
                throw new Exception("无法写入「下载」目录");
            }
            sink.resolver = cr;
            sink.uri = uri;
            sink.out = out;
            return sink;
        }
        File base = legacyDownloadDir();
        if (!base.exists() && !base.mkdirs()) throw new Exception("无法创建下载目录");
        File file = uniqueFile(base, name);
        sink.file = file;
        sink.out = new FileOutputStream(file);
        return sink;
    }

    private JSObject finishSink(Sink sink) throws Exception {
        if (sink.out != null) {
            sink.out.flush();
            sink.out.close();
            sink.out = null;
        }
        JSObject ret = new JSObject();
        ret.put("name", sink.name);
        ret.put("mime", sink.mime);
        ret.put("size", sink.size);
        if (sink.uri != null) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.IS_PENDING, 0);
            sink.resolver.update(sink.uri, values, null, null);
            ret.put("uri", sink.uri.toString());
            ret.put("path", sink.uri.toString());
        } else {
            MediaScannerConnection.scanFile(
                getContext(),
                new String[] { sink.file.getAbsolutePath() },
                new String[] { sink.mime },
                null
            );
            ret.put("uri", Uri.fromFile(sink.file).toString());
            ret.put("path", sink.file.getAbsolutePath());
        }
        return ret;
    }

    private void closeQuietly(Sink sink) {
        try {
            synchronized (sink) {
                if (sink.out != null) {
                    sink.out.close();
                    sink.out = null;
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private void discardSink(Sink sink) {
        closeQuietly(sink);
        try {
            if (sink.uri != null && sink.resolver != null) {
                sink.resolver.delete(sink.uri, null, null);
            } else if (sink.file != null && sink.file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                sink.file.delete();
            }
        } catch (Throwable ignored) {
        }
    }

    /* ============================== 交给系统下载器 ============================== */

    @PluginMethod
    public void enqueue(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !(url.startsWith("http://") || url.startsWith("https://"))) {
            call.reject("只支持 http(s) 下载地址");
            return;
        }
        if (needsStoragePermission()) {
            call.getData().put("__ckOp", "enqueue");
            requestPermissionForAlias("storage", call, "storagePermissionCallback");
            return;
        }
        doEnqueue(call);
    }

    private void doEnqueue(PluginCall call) {
        String url = call.getString("url");
        String name = safeName(call.getString("name", URLUtil.guessFileName(url, null, null)));
        String mime = safeMime(call.getString("mime", ""), name);
        try {
            long id = startSystemDownload(getContext(), url, name, mime, call.getString("cookie", ""));
            JSObject ret = new JSObject();
            ret.put("id", id);
            ret.put("name", name);
            call.resolve(ret);
        } catch (Throwable e) {
            call.reject("开始下载失败：" + msg(e));
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        Long id = call.getLong("id");
        if (id == null) {
            call.reject("缺少下载任务 id");
            return;
        }
        Cursor cursor = null;
        try {
            DownloadManager dm = (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
            cursor = dm == null ? null : dm.query(new DownloadManager.Query().setFilterById(id));
            JSObject ret = new JSObject();
            if (cursor == null || !cursor.moveToFirst()) {
                ret.put("state", "unknown");
                call.resolve(ret);
                return;
            }
            int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            long bytes = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
            long total = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
            ret.put("state", stateName(status));
            ret.put("bytes", bytes);
            ret.put("total", total);
            int titleIdx = cursor.getColumnIndex(DownloadManager.COLUMN_TITLE);
            if (titleIdx >= 0) ret.put("name", cursor.getString(titleIdx));
            int mimeIdx = cursor.getColumnIndex(DownloadManager.COLUMN_MEDIA_TYPE);
            if (mimeIdx >= 0) ret.put("mime", cursor.getString(mimeIdx));
            if (status == DownloadManager.STATUS_SUCCESSFUL) {
                Uri uri = dm.getUriForDownloadedFile(id);
                if (uri != null) ret.put("uri", uri.toString());
            } else if (status == DownloadManager.STATUS_FAILED) {
                int reasonIdx = cursor.getColumnIndex(DownloadManager.COLUMN_REASON);
                if (reasonIdx >= 0) ret.put("reasonCode", cursor.getInt(reasonIdx));
            }
            call.resolve(ret);
        } catch (Throwable e) {
            call.reject("查询下载状态失败：" + msg(e));
        } finally {
            if (cursor != null) cursor.close();
        }
    }

    /* ============================== 打开文件 ============================== */

    @PluginMethod
    public void open(PluginCall call) {
        String uriText = call.getString("uri");
        if (uriText == null || uriText.isEmpty()) {
            call.reject("缺少文件地址");
            return;
        }
        String mime = call.getString("mime", "");
        try {
            Uri uri = Uri.parse(uriText);
            if ("file".equalsIgnoreCase(uri.getScheme())) {
                File file = new File(uri.getPath());
                uri = FileProvider.getUriForFile(
                    getContext(),
                    getContext().getPackageName() + ".fileprovider",
                    file
                );
                if (mime == null || mime.isEmpty()) mime = guessMime(file.getName());
            } else if (mime == null || mime.isEmpty()) {
                mime = guessMime(uri.getLastPathSegment());
            }
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, mime == null || mime.isEmpty() ? "*/*" : mime);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Throwable e) {
            call.reject("打不开这个文件（可能没有可用的查看器）：" + msg(e));
        }
    }

    /* ============================== 权限 ============================== */

    private boolean needsStoragePermission() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
            && getContext().checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED;
    }

    private static boolean canWritePublic(Context ctx) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
            || ctx.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED;
    }

    @PermissionCallback
    private void storagePermissionCallback(PluginCall call) {
        String op = call.getData() == null ? null : call.getData().getString("__ckOp");
        if ("enqueue".equals(op)) {
            doEnqueue(call);
        } else {
            String name = safeName(call.getString("name", "download.bin"));
            String mime = safeMime(call.getString("mime", ""), name);
            beginSink(call, name, mime);
        }
    }

    /* ============================== 公共工具 ============================== */

    /**
     * 系统 DownloadManager 的统一下载入口。
     * 也供 MainActivity 的 DownloadListener 调用（服务器直接给 Content-Disposition 的
     * 导航下载，JS 拦不到，由这里兜底）。
     */
    public static long startSystemDownload(
        Context ctx,
        String url,
        String name,
        String mime,
        String cookie
    ) throws Exception {
        DownloadManager dm = (DownloadManager) ctx.getSystemService(Context.DOWNLOAD_SERVICE);
        if (dm == null) throw new Exception("系统下载服务不可用");
        DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
        request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        String safe = safeName(name);
        request.setTitle(safe);
        request.setDescription("Ckarefulon 下载");
        String subPath = DOWNLOAD_DIR + "/" + safe;
        if (canWritePublic(ctx)) {
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, subPath);
        } else {
            // 没有存储权限（Android 9 及以下拒绝授权）：落到应用专属目录，文件仍在，只是
            // 不在系统「下载」里。JS 侧的成功提示会如实带出路径。
            request.setDestinationInExternalFilesDir(ctx, Environment.DIRECTORY_DOWNLOADS, subPath);
        }
        if (mime != null && !mime.isEmpty()) request.setMimeType(mime);
        if (cookie != null && !cookie.isEmpty()) request.addRequestHeader("Cookie", cookie);
        return dm.enqueue(request);
    }

    /** MainActivity 的 DownloadListener：导航到带 Content-Disposition 的地址时兜底 */
    public static void handleNavigationDownload(
        Context ctx,
        WebView web,
        String url,
        String userAgent,
        String contentDisposition,
        String mime,
        long contentLength
    ) {
        if (url == null) return;
        if (url.startsWith("blob:") || url.startsWith("data:")) return; // JS 负责这两类
        try {
            String name = safeName(URLUtil.guessFileName(url, contentDisposition, mime));
            startSystemDownload(ctx, url, name, safeMime(mime, name), null);
            if (web != null) {
                String js =
                    "try{window.CkApp&&window.CkApp.ui&&window.CkApp.ui.toast&&window.CkApp.ui.toast(" +
                    JSONObject.quote("已开始下载：" + name) +
                    ",{type:'info',timeout:3000});}catch(e){}";
                web.post(() -> web.evaluateJavascript(js, null));
            }
        } catch (Throwable ignored) {
            // 下载兜底失败不能影响页面导航本身
        }
    }

    private File legacyDownloadDir() {
        File base = canWritePublic(getContext())
            ? Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            : getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        return new File(base, DOWNLOAD_DIR);
    }

    private static File uniqueFile(File dir, String name) {
        File file = new File(dir, name);
        if (!file.exists()) return file;
        String base = name;
        String ext = "";
        int dot = name.lastIndexOf('.');
        if (dot > 0) {
            base = name.substring(0, dot);
            ext = name.substring(dot);
        }
        for (int i = 1; i < 1000; i++) {
            File next = new File(dir, base + " (" + i + ")" + ext);
            if (!next.exists()) return next;
        }
        return new File(dir, base + "-" + System.currentTimeMillis() + ext);
    }

    private static String stateName(int status) {
        switch (status) {
            case DownloadManager.STATUS_SUCCESSFUL:
                return "successful";
            case DownloadManager.STATUS_FAILED:
                return "failed";
            case DownloadManager.STATUS_PAUSED:
                return "paused";
            case DownloadManager.STATUS_PENDING:
            case DownloadManager.STATUS_RUNNING:
            default:
                return "running";
        }
    }

    private static String safeMime(String mime, String name) {
        String m = mime == null ? "" : mime.trim();
        if (m.isEmpty() || "*/*".equals(m)) {
            String guessed = guessMime(name);
            return guessed == null ? "application/octet-stream" : guessed;
        }
        return m;
    }

    private static String guessMime(String name) {
        try {
            String ext = MimeTypeMap.getFileExtensionFromUrl(name);
            if (ext == null || ext.isEmpty()) {
                int dot = name == null ? -1 : name.lastIndexOf('.');
                if (dot > 0) ext = name.substring(dot + 1);
            }
            if (ext == null || ext.isEmpty()) return null;
            String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext.toLowerCase());
            return mime == null ? null : mime;
        } catch (Throwable e) {
            return null;
        }
    }

    private static String safeName(String name) {
        String s = name == null ? "" : name;
        s = s.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").replaceAll("\\s+", " ").trim();
        if (s.isEmpty() || ".".equals(s) || "..".equals(s)) s = "download.bin";
        if (s.length() > 120) {
            String ext = "";
            int dot = s.lastIndexOf('.');
            if (dot > 0 && s.length() - dot <= 12) ext = s.substring(dot);
            s = s.substring(0, 120 - ext.length()) + ext;
        }
        return s;
    }

    private static String msg(Throwable e) {
        String m = e == null ? null : e.getMessage();
        return m == null || m.isEmpty() ? String.valueOf(e) : m;
    }
}