// Tiny Node-API bridge. Files are pinned by open descriptors in the main process.
// fclonefileat creates a new inode or fails; it never overwrites an existing name.
#include <node_api.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <sys/xattr.h>
#include <unistd.h>
#include <limits.h>
#include <string.h>

static napi_value clone_to(napi_env env, napi_callback_info info) {
    napi_value args[3], result;
    size_t argc = 3, len;
    int32_t fd, mode;
    char dest[PATH_MAX];
    struct stat st;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 3 ||
        napi_get_value_int32(env, args[0], &fd) != napi_ok ||
        napi_get_value_string_utf8(env, args[1], NULL, 0, &len) != napi_ok || len >= sizeof dest ||
        napi_get_value_string_utf8(env, args[1], dest, sizeof dest, NULL) != napi_ok ||
        napi_get_value_int32(env, args[2], &mode) != napi_ok ||
        fstat(fd, &st) || !S_ISREG(st.st_mode)) {
        napi_throw_error(env, NULL, "Invalid attachment clone");
        return NULL;
    }
    // Negative mode is a metadata eligibility query. Data hashes cannot identify xattrs.
    if (mode < 0) {
        char names[128];
        ssize_t n = flistxattr(fd, names, sizeof names, 0);
        // macOS adds this protected attribute even to fresh, locally generated files.
        bool plain = n == 0 || (n == sizeof("com.apple.provenance") &&
                               !memcmp(names, "com.apple.provenance", sizeof("com.apple.provenance")));
        napi_get_boolean(env, plain && !st.st_flags, &result);
        return result;
    }
    if (fclonefileat(fd, AT_FDCWD, dest, CLONE_NOOWNERCOPY | CLONE_NOFOLLOW)) {
        if (errno == EEXIST) {
            napi_throw_error(env, "EEXIST", "Attachment already exists");
            return NULL;
        }
        napi_get_boolean(env, false, &result);
        return result;
    }
    if (fchmodat(AT_FDCWD, dest, mode & 0777, AT_SYMLINK_NOFOLLOW)) {
        napi_throw_error(env, NULL, "Cannot set attachment permissions");
        return NULL;
    }
    napi_get_boolean(env, true, &result);
    return result;
}
NAPI_MODULE_INIT() {
    napi_value fn;
    napi_create_function(env, "cloneTo", NAPI_AUTO_LENGTH, clone_to, NULL, &fn);
    return fn;
}
