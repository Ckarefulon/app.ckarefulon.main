package app.ckarefulon.main;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;

/**
 * App 客户端（APK）更新：下载 + 安装。
 *
 * 为什么不交给系统浏览器：网页里点 APK 链接在 WebView 里会直接打开一个
 * 打不开的页面（或静默失败），也没法做进度/多源切换。
 *
 * 下载放在原生线程：GitHub 的 Release 资源在国内很慢，JS 侧还要受 CORS 限制。
 * 这里按 manifest 给的 apkUrls 顺序尝试（jsDelivr 加速源 → raw → GitHub Release），
 * 失败自动换下一个源。进度由 JS 轮询 status()（不依赖 Capacitor 插件事件——
 * 事件通道在测试里不好模拟，轮询还能跨页面恢复）。
 *
 * 文件落在 cache/apk/（FileProvider 已开放 cache-path "apk"），
 * 安装走 ACTION_VIEW + application/vnd.android.package-archive；
 * Android 8+ 未授权「安装未知应用」时先跳系统设置。
 */
@CapacitorPlugin(name = "CkApk")
public class CkApkPlugin extends Plugin {

    private static final String STATE_IDLE = "idle";
    private static final String STATE_RUNNING = "running";
    private static final String STATE_DONE = "done";
    private static final String STATE_ERROR = "error";

    private final Object lock = new Object();
    private volatile String state = STATE_IDLE;
    private volatile String error = null;
    private volatile String donePath = null;
    private volatile long bytes = 0;
    private volatile long total = -1;
    private volatile int sourceIndex = 0;
    private volatile int sourceCount = 0;
    private volatile long speed = 0;
    private volatile boolean canceled = false;
    private volatile HttpURLConnection connection = null;
    private Thread worker = null;

    @PluginMethod
    public void download(PluginCall call) {
        JSArray urlsArg = call.getArray("urls");
        final List<String> urls = new ArrayList<>();
        if (urlsArg != null) {
            try {
                for (Object o : urlsArg.toList()) {
                    if (o != null) urls.add(String.valueOf(o));
                }
            } catch (Throwable ignored) {
            }
        }
        final String name = safeName(call.getString("name", "update.apk"));
        final String sha256 = call.getString("sha256", "");
        final String certSha256 = call.getString("certSha256", "");
        if (urls.isEmpty()) {
            call.reject("没有可用的下载地址");
            return;
        }
        synchronized (lock) {
            if (STATE_RUNNING.equals(state)) {
                call.reject("已经在下载中了");
                return;
            }
            state = STATE_RUNNING;
            error = null;
            donePath = null;
            bytes = 0;
            total = call.getLong("size", -1L);
            sourceIndex = 0;
            sourceCount = urls.size();
            speed = 0;
            canceled = false;
        }
        worker = new Thread(() -> runDownload(urls, name, sha256, certSha256));
        worker.setDaemon(true);
        worker.start();
        JSObject ret = new JSObject();
        ret.put("started", true);
        ret.put("name", name);
        call.resolve(ret);
    }

    private void runDownload(List<String> urls, String name, String sha256, String certSha256) {
        File dir = new File(getContext().getCacheDir(), "apk");
        if (!dir.exists() && !dir.mkdirs()) {
            fail("无法创建下载目录");
            return;
        }
        File out = new File(dir, name);
        File part = new File(dir, name + ".part");
        Throwable last = null;
        for (int i = 0; i < urls.size(); i++) {
            if (canceled) break;
            String url = urls.get(i);
            synchronized (lock) {
                sourceIndex = i + 1;
                bytes = 0;
                speed = 0;
            }
            try {
                fetch(url, part, urls.size());
                if (canceled) throw new Exception("已取消");
                if (sha256 != null && !sha256.isEmpty()) {
                    String got = sha256(part);
                    if (!got.equalsIgnoreCase(sha256)) {
                        throw new Exception("安装包校验失败（sha256 不匹配）");
                    }
                }
                // 加速线路是第三方中转：清单和 sha256 都可能被替换，必须用内置的
                // 签名指纹兜底 —— 只有我们自己的证书签出来的包才允许进入安装流程。
                verifyApkSignature(part, certSha256);
                if (out.exists() && !out.delete()) {
                    // 覆盖旧文件失败时保留 .part 让用户还能在文件管理器里找到
                }
                if (!part.renameTo(out)) {
                    copyFile(part, out);
                    part.delete();
                }
                synchronized (lock) {
                    //noinspection ResultOfMethodCallIgnored
                    bytes = out.length();
                    total = bytes;
                    state = STATE_DONE;
                    donePath = out.getAbsolutePath();
                    speed = 0;
                }
                return;
            } catch (Throwable e) {
                last = e;
                if (canceled) break;
                // 换下一个源；最后失败时把原因留下
            }
        }
        part.delete();
        if (canceled) fail("已取消下载");
        else fail("下载失败：" + msg(last));
    }

    private void fetch(String url, File out, int sourceTotal) throws Exception {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            connection = c;
            c.setConnectTimeout(8000);
            c.setReadTimeout(25000);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("User-Agent", "Ckarefulon-Android");
            c.setRequestProperty("Accept", "*/*");
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) throw new Exception("HTTP " + code);
            long contentLength = c.getContentLengthLong();
            synchronized (lock) {
                total = contentLength > 0 ? contentLength : -1;
                bytes = 0;
            }
            long start = System.currentTimeMillis();
            long lastTick = 0;
            try (InputStream in = c.getInputStream(); OutputStream os = new FileOutputStream(out)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) {
                    if (canceled) throw new Exception("已取消");
                    os.write(buf, 0, n);
                    synchronized (lock) {
                        bytes += n;
                    }
                    long now = System.currentTimeMillis();
                    if (now - lastTick > 200) {
                        lastTick = now;
                        long elapsed = Math.max(1, now - start);
                        synchronized (lock) {
                            speed = bytes * 1000 / elapsed;
                        }
                    }
                }
                if (canceled) throw new Exception("已取消");
                os.flush();
            }
        } finally {
            connection = null;
            if (c != null) c.disconnect();
        }
    }

    private void fail(String reason) {
        synchronized (lock) {
            error = reason;
            state = STATE_ERROR;
            speed = 0;
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject ret = new JSObject();
        synchronized (lock) {
            ret.put("state", state);
            ret.put("bytes", bytes);
            ret.put("total", total);
            ret.put("sourceIndex", sourceIndex);
            ret.put("sourceCount", sourceCount);
            ret.put("speed", speed);
            if (STATE_DONE.equals(state) && donePath != null) ret.put("path", donePath);
            if (STATE_ERROR.equals(state) && error != null) ret.put("error", error);
            if (STATE_DONE.equals(state) && donePath != null) {
                File f = new File(donePath);
                ret.put("name", f.getName());
            }
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        canceled = true;
        HttpURLConnection c = connection;
        if (c != null) {
            try {
                c.disconnect();
            } catch (Throwable ignored) {
            }
        }
        JSObject ret = new JSObject();
        ret.put("canceled", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void install(PluginCall call) {
        String path = call.getString("path");
        if (path == null || path.isEmpty()) {
            call.reject("缺少安装包路径");
            return;
        }
        File file = new File(path);
        if (!file.exists()) {
            call.reject("安装包不存在（可能已被清理），请重新下载");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            PackageManager pm = getContext().getPackageManager();
            if (!pm.canRequestPackageInstalls()) {
                // 先引导用户去开「安装未知应用」；开完回来点「安装」即可
                try {
                    Intent intent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName())
                    );
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(intent);
                } catch (Throwable ignored) {
                }
                JSObject ret = new JSObject();
                ret.put("needsPermission", true);
                call.resolve(ret);
                return;
            }
        }
        try {
            Uri uri = FileProvider.getUriForFile(
                getContext(),
                getContext().getPackageName() + ".fileprovider",
                file
            );
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            JSObject ret = new JSObject();
            ret.put("started", true);
            call.resolve(ret);
        } catch (Throwable e) {
            call.reject("打不开系统安装器：" + msg(e));
        }
    }

    @PluginMethod
    public void canInstall(PluginCall call) {
        boolean allowed = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            allowed = getContext().getPackageManager().canRequestPackageInstalls();
        }
        JSObject ret = new JSObject();
        ret.put("allowed", allowed);
        call.resolve(ret);
    }

    /** 兜底：用系统浏览器打开 Release 页（应用内下载怎么都不行时） */
    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("缺少地址");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Throwable e) {
            call.reject("打不开浏览器：" + msg(e));
        }
    }

    /** 校验 APK 的包名 + 签名证书指纹（防加速线路/清单被中间人替换） */
    private void verifyApkSignature(File apk, String expectedCertSha256) throws Exception {
        if (expectedCertSha256 == null || expectedCertSha256.isEmpty()) return;
        PackageManager pm = getContext().getPackageManager();
        PackageInfo info;
        if (Build.VERSION.SDK_INT >= 33) {
            info = pm.getPackageArchiveInfo(apk.getAbsolutePath(), PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES));
        } else {
            //noinspection deprecation
            info = pm.getPackageArchiveInfo(apk.getAbsolutePath(), PackageManager.GET_SIGNING_CERTIFICATES);
        }
        if (info == null) throw new Exception("安装包无法解析（可能已损坏）");
        if (!getContext().getPackageName().equals(info.packageName)) {
            throw new Exception("包名不一致（" + info.packageName + "），已拒绝安装");
        }
        Signature[] signatures = null;
        if (Build.VERSION.SDK_INT >= 28) {
            SigningInfo signingInfo = info.signingInfo;
            if (signingInfo != null) signatures = signingInfo.getApkContentsSigners();
        } else {
            //noinspection deprecation
            signatures = info.signatures;
        }
        if (signatures == null || signatures.length == 0) throw new Exception("读不到安装包签名，已拒绝安装");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] hash = digest.digest(signatures[0].toByteArray());
        StringBuilder sb = new StringBuilder();
        for (byte b : hash) sb.append(String.format("%02x", b & 0xff));
        String got = sb.toString();
        if (!got.equalsIgnoreCase(expectedCertSha256.replace(":", "").trim())) {
            throw new Exception("签名不一致（可能被加速线路替换），已拒绝安装");
        }
    }

    private static void copyFile(File from, File to) throws Exception {
        try (InputStream in = new FileInputStream(from); OutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            out.flush();
        }
    }

    private static String sha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) digest.update(buf, 0, n);
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : digest.digest()) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }

    private static String safeName(String name) {
        String s = name == null ? "" : name;
        s = s.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").replaceAll("\\s+", " ").trim();
        if (s.isEmpty() || ".".equals(s) || "..".equals(s)) s = "update.apk";
        if (!s.toLowerCase().endsWith(".apk")) s = s + ".apk";
        if (s.length() > 100) s = s.substring(0, 96) + ".apk";
        return s;
    }

    private static String msg(Throwable e) {
        String m = e == null ? null : e.getMessage();
        return m == null || m.isEmpty() ? String.valueOf(e) : m;
    }
}