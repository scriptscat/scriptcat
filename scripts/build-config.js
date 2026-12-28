/**
 * 打包时解析 agent 开关：默认稳定版屏蔽、beta 开启；
 * 环境变量 SC_DISABLE_AGENT 显式覆盖（"true" 屏蔽 / "false" 开启）。
 * @param {{ isBeta: boolean, disableEnv: string | undefined }} param
 * @returns {boolean}
 */
export function resolveAgentEnabled({ isBeta, disableEnv }) {
  if (disableEnv === "true") return false;
  if (disableEnv === "false") return true;
  return isBeta;
}

/**
 * 屏蔽 agent 时移除仅 agent 使用的 debugger 权限，其余权限保持不变。
 * 启用 agent 时原样返回，屏蔽时返回新对象，不修改入参。
 * @template {{ permissions?: string[] }} T
 * @param {T} manifest
 * @param {boolean} agentEnabled
 * @returns {T}
 */
export function applyAgentManifest(manifest, agentEnabled) {
  if (agentEnabled) return manifest;
  return {
    ...manifest,
    permissions: (manifest.permissions || []).filter((permission) => permission !== "debugger"),
  };
}

export const FIREFOX_SANDBOX_CSP =
  "sandbox allow-downloads allow-forms allow-modals allow-orientation-lock allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-presentation allow-scripts allow-storage-access-by-user-activation allow-top-navigation allow-top-navigation-by-user-activation allow-top-navigation-to-custom-protocols; script-src 'unsafe-inline' 'unsafe-eval' https: http: data: blob: 'self';";

/**
 * Firefox MV3 的 sandbox manifest 支持要求显式声明 CSP；Chrome 继续使用原有 manifest。
 * @template {object} T
 * @param {T} manifest
 * @returns {T & { content_security_policy: { sandbox: string } }}
 */
export function applyFirefoxSandboxManifest(manifest) {
  return {
    ...manifest,
    content_security_policy: {
      sandbox: FIREFOX_SANDBOX_CSP,
    },
  };
}

/**
 * 生成 Chrome 打包使用的 manifest，不修改共用源对象。
 * @template {{ permissions?: string[], optional_permissions: string[], background: object, content_security_policy?: object }} T
 * @param {T} manifest
 * @param {boolean} agentEnabled
 * @returns {T}
 */
export function createChromeManifest(manifest, agentEnabled) {
  const background = { ...manifest.background };
  delete background.scripts;
  const contentSecurityPolicy = manifest.content_security_policy ? { ...manifest.content_security_policy } : undefined;
  if (contentSecurityPolicy) {
    delete contentSecurityPolicy.sandbox;
  }

  return applyAgentManifest(
    {
      ...manifest,
      background,
      optional_permissions: manifest.optional_permissions.filter((permission) => permission !== "userScripts"),
      ...(contentSecurityPolicy ? { content_security_policy: contentSecurityPolicy } : {}),
    },
    agentEnabled
  );
}

/**
 * 生成 Firefox 打包使用的 manifest，不修改共用源对象。
 * @template {{ permissions: string[], optional_permissions: string[], background: object }} T
 * @param {T} manifest
 * @param {boolean} agentEnabled
 * @param {string} firefoxId
 * @returns {T}
 */
export function createFirefoxManifest(manifest, agentEnabled, firefoxId) {
  const background = { ...manifest.background };
  delete background.service_worker;
  const optionalPermissions = manifest.optional_permissions.filter((permission) => permission !== "background");
  if (!optionalPermissions.includes("webRequestBlocking")) {
    optionalPermissions.push("webRequestBlocking");
  }

  const result = applyFirefoxSandboxManifest(
    applyAgentManifest(
      {
        ...manifest,
        background,
        permissions: manifest.permissions.filter(
          (permission) => !["userScripts", "debugger", "offscreen", "background"].includes(permission)
        ),
        optional_permissions: optionalPermissions,
        incognito: "spanning",
        commands: { _execute_action: {} },
        browser_specific_settings: {
          gecko: {
            id: firefoxId,
            strict_min_version: "154.0",
            data_collection_permissions: {
              required: ["none"],
              optional: ["authenticationInfo", "personallyIdentifyingInfo"],
            },
          },
        },
      },
      agentEnabled
    )
  );
  delete result.message_serialization;
  // Firefox 不支持 use_dynamic_url，会报清单警告；它的扩展地址每次安装都随机生成，网页本来就无从得知
  result.web_accessible_resources = manifest.web_accessible_resources?.map(({ resources, matches }) => ({
    resources,
    matches,
  }));
  // 不声明时 Firefox MV3 扩展页面默认 CSP 为 "script-src 'self'; upgrade-insecure-requests;"，
  // 后台页发出的 GM_xmlhttpRequest 等 http:// 请求会被强制升级为 https:// 而失败（#1846）。
  // 显式声明后脚本策略与默认一致，只去掉 upgrade-insecure-requests，与 Chrome MV3 行为对齐。
  result.content_security_policy = { ...result.content_security_policy, extension_pages: "script-src 'self';" };
  return result;
}
