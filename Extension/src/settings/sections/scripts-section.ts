// Section 4: Scripts (`id="section-scripts"`, `data-section="scripts"`).
// Covers Allow User Scripts non-link banner, HTTPS URL import + review sheet, local .user.js import,
// Check for updates -> Update available + Review update (never auto-applying), Versions rollback,
// Export .user.js, Clear AI cache, and Delete + 8s Undo.
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import { buildExtensionsSettingsUrl } from '@/shared/permissions';
import {
  generateScriptSlug,
  parseExternalUserScript,
  replaceMetadataLines,
  SUPPORTED_GM_GRANTS,
  serializeUserScript,
  validateConnectHostEntry
} from '@/shared/scripts';
import type { PublicConfigSnapshot, ScriptAvailableUpdate, ScriptImportPreview, UserScriptRecord, UserScriptVersion } from '@/shared/types';
import {
  copyTextToClipboard,
  getExtensionId,
  type SettingsContext,
  type SettingsSectionHandle,
  triggerTextDownload,
  validateHttpsUserscriptUrl
} from '../types';

const LOCAL_SCRIPT_IMPORT_MAX_BYTES = 2 * 1024 * 1024;

export interface ScriptsSectionHandle extends SettingsSectionHandle {
  refresh(): Promise<void>;
}

export function createScriptsSection(ctx: SettingsContext): ScriptsSectionHandle {
  const { doc } = ctx;

  const section = doc.createElement('section');
  section.id = 'section-scripts';
  section.dataset.section = 'scripts';
  section.className = 'wk-settings-section';
  section.setAttribute('aria-labelledby', 'wk-heading-scripts');

  const head = doc.createElement('div');
  head.className = 'wk-settings-section-head';
  const heading = doc.createElement('h2');
  heading.id = 'wk-heading-scripts';
  heading.className = 'wk-type-headline';

  head.appendChild(heading);
  section.appendChild(head);

  // Allow User Scripts banner (rendered ONLY when checkUserScripts returns available: false)
  const allowScriptsBanner = doc.createElement('div');
  allowScriptsBanner.className = 'wk-banner wk-banner-warning';
  allowScriptsBanner.hidden = true;
  section.appendChild(allowScriptsBanner);

  // Import from HTTPS URL
  const importUrlField = doc.createElement('div');
  importUrlField.className = 'wk-field';
  const importUrlLabel = doc.createElement('label');
  importUrlLabel.className = 'wk-field-label';
  importUrlLabel.htmlFor = 'wk-script-import-url';

  const importUrlRow = doc.createElement('div');
  importUrlRow.className = 'wk-input-row';

  const importUrlInput = doc.createElement('input');
  importUrlInput.type = 'url';
  importUrlInput.id = 'wk-script-import-url';
  importUrlInput.name = 'userscriptUrl';
  importUrlInput.className = 'wk-input';
  importUrlInput.setAttribute('autocorrect', 'off');
  importUrlInput.setAttribute('autocapitalize', 'none');
  importUrlInput.spellcheck = false;

  const importUrlBtn = doc.createElement('button');
  importUrlBtn.type = 'button';
  importUrlBtn.className = 'wk-btn wk-btn-secondary';

  importUrlRow.append(importUrlInput, importUrlBtn);
  importUrlField.append(importUrlLabel, importUrlRow);
  section.appendChild(importUrlField);

  // Import local .user.js file
  const importFileField = doc.createElement('div');
  importFileField.className = 'wk-field';
  const importFileLabel = doc.createElement('label');
  importFileLabel.className = 'wk-field-label';
  importFileLabel.htmlFor = 'wk-script-import-file';
  const importFileInput = doc.createElement('input');
  importFileInput.type = 'file';
  importFileInput.id = 'wk-script-import-file';
  importFileInput.name = 'userscriptFile';
  importFileInput.className = 'wk-file-input';
  importFileInput.accept = '.user.js,.js,text/javascript';
  importFileField.append(importFileLabel, importFileInput);
  section.appendChild(importFileField);

  // Status / error banners
  const scriptStatusEl = doc.createElement('p');
  scriptStatusEl.className = 'wk-inline-status';
  scriptStatusEl.setAttribute('role', 'status');
  scriptStatusEl.setAttribute('aria-live', 'polite');
  scriptStatusEl.hidden = true;

  const scriptErrorEl = doc.createElement('p');
  scriptErrorEl.className = 'wk-field-error';
  scriptErrorEl.setAttribute('role', 'alert');
  scriptErrorEl.dataset.tone = 'error';
  scriptErrorEl.hidden = true;

  section.append(scriptStatusEl, scriptErrorEl);

  // Installed scripts list
  const scriptsList = doc.createElement('ul');
  scriptsList.className = 'wk-list';
  section.appendChild(scriptsList);

  // Actions row placed AFTER scriptsList so per-script "Review update" precedes "Check for updates" in DOM order.
  const scriptsFooterActions = doc.createElement('div');
  scriptsFooterActions.className = 'wk-actions-row';
  const checkUpdatesBtn = doc.createElement('button');
  checkUpdatesBtn.type = 'button';
  checkUpdatesBtn.className = 'wk-btn wk-btn-secondary wk-btn-sm';
  scriptsFooterActions.appendChild(checkUpdatesBtn);
  section.appendChild(scriptsFooterActions);

  let userScriptsAvailable = true;
  let scripts: UserScriptRecord[] = [];
  const updatesByScriptId = new Map<string, ScriptAvailableUpdate>();
  const expandedVersions = new Map<string, UserScriptVersion[]>();

  const showError = (message: string): void => {
    scriptStatusEl.hidden = true;
    scriptStatusEl.textContent = '';
    scriptErrorEl.textContent = message;
    scriptErrorEl.hidden = false;
    ctx.announceAlert(message);
  };

  const showStatus = (message: string): void => {
    scriptErrorEl.hidden = true;
    scriptErrorEl.textContent = '';
    scriptStatusEl.dataset.state = 'success';
    scriptStatusEl.textContent = message;
    scriptStatusEl.hidden = false;
    ctx.announceStatus(message);
  };

  const clearFeedback = (): void => {
    scriptErrorEl.hidden = true;
    scriptErrorEl.textContent = '';
    scriptStatusEl.hidden = true;
    scriptStatusEl.textContent = '';
  };

  const renderAllowScriptsBanner = (): void => {
    if (userScriptsAvailable) {
      allowScriptsBanner.hidden = true;
      allowScriptsBanner.replaceChildren();
      return;
    }

    const extUrl = buildExtensionsSettingsUrl(getExtensionId(ctx.chromeApi));
    const frag = doc.createDocumentFragment();

    const title = doc.createElement('p');
    title.className = 'wk-field-label';
    title.textContent = t('settings.scripts.allowUserScriptsBanner');
    frag.appendChild(title);

    const detail = doc.createElement('p');
    detail.className = 'wk-type-footnote';
    detail.textContent = t('settings.scripts.allowUserScriptsDetail');
    frag.appendChild(detail);

    const urlRow = doc.createElement('div');
    urlRow.className = 'wk-actions-row';

    // Non-link <code> element ONLY (ZERO <a href="chrome://..."> links!).
    const code = doc.createElement('code');
    code.className = 'wk-code-inline';
    code.textContent = extUrl;

    const copyBtn = doc.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'wk-btn wk-btn-secondary wk-btn-sm';
    copyBtn.textContent = t('settings.scripts.copyExtensionsUrl');
    copyBtn.addEventListener('click', () => {
      void (async () => {
        await copyTextToClipboard(extUrl);
        showStatus(t('common.copied'));
      })();
    });

    urlRow.append(code, copyBtn);
    frag.appendChild(urlRow);

    allowScriptsBanner.replaceChildren(frag);
    allowScriptsBanner.hidden = false;
  };

  const renderScriptsList = (): void => {
    const frag = doc.createDocumentFragment();
    if (scripts.length === 0) {
      const empty = doc.createElement('li');
      empty.className = 'wk-field-hint';
      empty.textContent = t('settings.scripts.empty');
      frag.appendChild(empty);
      scriptsList.replaceChildren(frag);
      return;
    }

    for (const script of scripts) {
      const li = doc.createElement('li');
      li.className = 'wk-list-row';
      li.dataset.scriptId = script.id;

      const top = doc.createElement('div');
      top.className = 'wk-list-row-top';

      const info = doc.createElement('div');
      info.className = 'wk-switch-copy';

      const titleRow = doc.createElement('div');
      titleRow.className = 'wk-actions-row';

      const nameEl = doc.createElement('span');
      nameEl.className = 'wk-list-row-title';
      nameEl.textContent = script.name;
      titleRow.appendChild(nameEl);

      const verText = script.metadata.authorVersion || `v${script.version}`;
      const verSeal = doc.createElement('span');
      verSeal.className = 'wk-seal';
      verSeal.textContent = verText;
      titleRow.appendChild(verSeal);

      const pendingUpdate = updatesByScriptId.get(script.id);
      if (pendingUpdate || script.updateAvailable) {
        const updateSeal = doc.createElement('span');
        updateSeal.className = 'wk-seal wk-seal-gold';
        updateSeal.textContent = t('settings.scripts.updateAvailable');
        titleRow.appendChild(updateSeal);
      }

      info.appendChild(titleRow);

      const metaEl = doc.createElement('span');
      metaEl.className = 'wk-list-row-meta wk-type-code';
      metaEl.textContent = script.matchRules.join(', ');
      info.appendChild(metaEl);

      const toggle = doc.createElement('input');
      toggle.type = 'checkbox';
      toggle.className = 'wk-switch';
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-label', script.name);
      toggle.checked = script.enabled;
      toggle.addEventListener('change', () => {
        void (async () => {
          const res = await ctx.sendMessage<{ script: UserScriptRecord }>('toggleScript', {
            scriptId: script.id,
            enabled: toggle.checked
          });
          if (res.success && res.data?.script) {
            scripts = scripts.map(s => (s.id === script.id ? res.data.script : s));
            renderScriptsList();
          } else {
            toggle.checked = !toggle.checked;
            showError(res.success ? t('error.unknown') : res.error);
          }
        })();
      });

      top.append(info, toggle);
      li.appendChild(top);

      // Action buttons row
      const actions = doc.createElement('div');
      actions.className = 'wk-actions-row';

      if (pendingUpdate || script.updateAvailable) {
        const reviewBtn = doc.createElement('button');
        reviewBtn.type = 'button';
        reviewBtn.className = 'wk-btn wk-btn-primary wk-btn-sm';
        reviewBtn.textContent = t('settings.scripts.reviewUpdate');
        reviewBtn.addEventListener('click', () => {
          const targetUrl =
            pendingUpdate?.downloadUrl
            || pendingUpdate?.checkUrl
            || script.metadata.downloadUrl
            || script.metadata.updateUrl
            || script.metadata.installUrl
            || (script.source.kind === 'imported' ? script.source.installUrl : undefined);
          if (!targetUrl) {
            showError(t('settings.scripts.importError'));
            return;
          }
          void openPreviewForUrl(targetUrl, script.id);
        });
        actions.appendChild(reviewBtn);
      }

      const versionsBtn = doc.createElement('button');
      versionsBtn.type = 'button';
      versionsBtn.className = 'wk-btn wk-btn-secondary wk-btn-sm';
      const isExpanded = expandedVersions.has(script.id);
      versionsBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
      versionsBtn.textContent = t('settings.scripts.versions');
      versionsBtn.addEventListener('click', () => {
        if (expandedVersions.has(script.id)) {
          expandedVersions.delete(script.id);
          renderScriptsList();
          return;
        }
        void (async () => {
          const res = await ctx.sendMessage<{ script: UserScriptRecord | null; versions: UserScriptVersion[] }>('getScript', {
            scriptId: script.id
          });
          if (res.success && res.data) {
            expandedVersions.set(script.id, Array.isArray(res.data.versions) ? res.data.versions : []);
            renderScriptsList();
          } else {
            showError(res.success ? t('error.unknown') : res.error);
          }
        })();
      });
      actions.appendChild(versionsBtn);

      const exportBtn = doc.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'wk-btn wk-btn-secondary wk-btn-sm';
      exportBtn.textContent = t('settings.scripts.exportUserJs');
      exportBtn.addEventListener('click', () => {
        const serialized = serializeUserScript(script);
        const slug = generateScriptSlug(script.name) || script.id;
        triggerTextDownload(doc, `${slug}.user.js`, serialized, 'text/javascript');
      });
      actions.appendChild(exportBtn);

      const clearCacheBtn = doc.createElement('button');
      clearCacheBtn.type = 'button';
      clearCacheBtn.className = 'wk-btn wk-btn-secondary wk-btn-sm';
      clearCacheBtn.textContent = t('settings.scripts.clearAiCache');
      clearCacheBtn.addEventListener('click', () => {
        void (async () => {
          const res = await ctx.sendMessage<{ cleared: number }>('clearScriptAiCache', { scriptId: script.id });
          if (res.success && res.data) {
            showStatus(t('settings.scripts.aiCacheCleared', { count: String(res.data.cleared) }));
          } else {
            showError(res.success ? t('error.unknown') : res.error);
          }
        })();
      });
      actions.appendChild(clearCacheBtn);

      const deleteBtn = doc.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'wk-btn wk-btn-danger wk-btn-sm';
      deleteBtn.textContent = t('common.delete');
      deleteBtn.addEventListener('click', () => {
        void (async () => {
          const res = await ctx.sendMessage<{ deleted: boolean; undoToken?: string }>('deleteScript', {
            scriptId: script.id
          });
          if (!res.success) {
            showError(res.error);
            return;
          }
          expandedVersions.delete(script.id);
          updatesByScriptId.delete(script.id);
          scripts = scripts.filter(s => s.id !== script.id);
          renderScriptsList();

          const undoToken = res.data?.undoToken;
          if (undoToken) {
            ctx.showUndoToast(t('settings.scripts.deletedUndo', { name: script.name }), async () => {
              const undoRes = await ctx.sendMessage<{ script: UserScriptRecord }>('undoDeleteScript', { undoToken });
              if (undoRes.success) {
                await refresh();
              }
            });
          }
        })();
      });
      actions.appendChild(deleteBtn);

      li.appendChild(actions);

      // Expanded version history panel
      if (isExpanded) {
        const versions = expandedVersions.get(script.id) ?? [];
        const versionsPanel = doc.createElement('div');
        versionsPanel.className = 'wk-versions-panel';

        if (versions.length === 0) {
          const emptyVer = doc.createElement('p');
          emptyVer.className = 'wk-field-hint';
          emptyVer.textContent = t('settings.scripts.noVersions');
          versionsPanel.appendChild(emptyVer);
        } else {
          for (const ver of versions) {
            const verRow = doc.createElement('div');
            verRow.className = 'wk-list-row-top';

            const verMeta = doc.createElement('span');
            verMeta.className = 'wk-list-row-meta';
            verMeta.textContent = `v${ver.version} · ${ver.savedAt}`;

            const restoreBtn = doc.createElement('button');
            restoreBtn.type = 'button';
            restoreBtn.className = 'wk-btn wk-btn-secondary wk-btn-sm';
            restoreBtn.textContent = t('settings.scripts.restore');
            restoreBtn.addEventListener('click', () => {
              void (async () => {
                const res = await ctx.sendMessage<{ script: UserScriptRecord }>('rollbackScript', {
                  scriptId: script.id,
                  targetVersion: ver.version
                });
                if (res.success) {
                  expandedVersions.delete(script.id);
                  await refresh();
                  showStatus(t('common.done'));
                } else {
                  showError(res.error);
                }
              })();
            });

            verRow.append(verMeta, restoreBtn);
            versionsPanel.appendChild(verRow);
          }
        }
        li.appendChild(versionsPanel);
      }

      frag.appendChild(li);
    }

    scriptsList.replaceChildren(frag);
  };

  const openPreviewForUrl = async (url: string, existingScriptId?: string): Promise<void> => {
    clearFeedback();
    const res = await ctx.sendMessage<{ preview: ScriptImportPreview }>('previewScriptImport', {
      url,
      ...(existingScriptId ? { existingScriptId } : {})
    });
    if (!res.success || !res.data?.preview) {
      showError(res.success ? t('settings.scripts.importError') : `${t('settings.scripts.importError')} ${res.error}`);
      return;
    }

    const preview = res.data.preview;
    ctx.openScriptReview(preview, async enable => {
      const confirmRes = await ctx.sendMessage<{ script: UserScriptRecord }>('confirmScriptImport', {
        url: preview.installUrl,
        ...(preview.existingScriptId ? { existingScriptId: preview.existingScriptId } : {}),
        enable
      });
      if (!confirmRes.success) {
        showError(confirmRes.error);
        return;
      }
      if (existingScriptId) {
        updatesByScriptId.delete(existingScriptId);
      }
      importUrlInput.value = '';
      await refresh();
      showStatus(t('common.done'));
    });
  };

  importUrlBtn.addEventListener('click', () => {
    const check = validateHttpsUserscriptUrl(importUrlInput.value);
    if (!check.valid) {
      importUrlInput.setAttribute('aria-invalid', 'true');
      showError(t('settings.scripts.importError'));
      return;
    }
    importUrlInput.removeAttribute('aria-invalid');
    void openPreviewForUrl(check.url);
  });

  importUrlInput.addEventListener('input', () => {
    if (validateHttpsUserscriptUrl(importUrlInput.value).valid) {
      importUrlInput.removeAttribute('aria-invalid');
    }
  });

  importFileInput.addEventListener('change', () => {
    const file = importFileInput.files?.[0];
    if (!file) {
      return;
    }
    void (async () => {
      clearFeedback();
      try {
        if (typeof file.size === 'number' && file.size > LOCAL_SCRIPT_IMPORT_MAX_BYTES) {
          showError(t('settings.scripts.importError'));
          return;
        }
        const text = await file.text();
        if (new TextEncoder().encode(text).byteLength > LOCAL_SCRIPT_IMPORT_MAX_BYTES) {
          showError(t('settings.scripts.importError'));
          return;
        }
        const parsed = parseExternalUserScript(text);

        const validGrants: string[] = [];
        const seenGrants = new Set<string>();
        for (const rawGrant of parsed.metadata.grants) {
          const trimmed = rawGrant.trim();
          if (trimmed && SUPPORTED_GM_GRANTS.has(trimmed) && !seenGrants.has(trimmed)) {
            seenGrants.add(trimmed);
            validGrants.push(trimmed);
          }
        }

        const validConnectHosts: string[] = [];
        const seenConnectHosts = new Set<string>();
        for (const rawHost of parsed.metadata.connectHosts) {
          const validated = validateConnectHostEntry(rawHost);
          if (validated && !seenConnectHosts.has(validated)) {
            seenConnectHosts.add(validated);
            validConnectHosts.push(validated);
          }
        }

        const {
          grants: _untrustedGrants,
          connectHosts: _untrustedConnectHosts,
          excludePatterns: _untrustedExcludes,
          provides: _untrustedProvides,
          threadMatches: _untrustedThreadMatches,
          listMatches: _untrustedListMatches,
          testUrls: _untrustedTestUrls,
          ...safeMetadataRest
        } = parsed.metadata;

        let sanitizedLines = parsed.metadata.lines.filter(line => !line.key.toLowerCase().startsWith('@wukong-'));
        sanitizedLines = replaceMetadataLines(sanitizedLines, '@grant', validGrants);
        sanitizedLines = replaceMetadataLines(sanitizedLines, '@connect', validConnectHosts);

        const res = await ctx.sendMessage<{ script: UserScriptRecord }>('saveScript', {
          name: parsed.name,
          matchRules: parsed.matchRules,
          js: parsed.js,
          css: parsed.css,
          injectionTime: parsed.injectionTime,
          environment: parsed.environment,
          enabled: false,
          grants: validGrants,
          connectHosts: validConnectHosts,
          excludePatterns: parsed.metadata.excludePatterns,
          source: { kind: 'imported' },
          origin: { kind: 'imported' },
          metadata: {
            ...safeMetadataRest,
            lines: sanitizedLines
          }
        });
        if (!res.success) {
          showError(res.error);
          return;
        }
        await refresh();
        showStatus(t('common.done'));
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        showError(`${t('settings.scripts.importError')} ${detail}`);
      } finally {
        importFileInput.value = '';
      }
    })();
  });

  checkUpdatesBtn.addEventListener('click', () => {
    void (async () => {
      clearFeedback();
      checkUpdatesBtn.disabled = true;
      try {
        const res = await ctx.sendMessage<{ updates: ScriptAvailableUpdate[] }>('checkScriptUpdates');
        if (!res.success) {
          showError(res.error);
          return;
        }
        updatesByScriptId.clear();
        const updates = Array.isArray(res.data?.updates) ? res.data.updates : [];
        for (const upd of updates) {
          updatesByScriptId.set(upd.scriptId, upd);
        }
        await refreshListOnly();
        if (updates.length === 0) {
          showStatus(t('settings.scripts.noUpdates'));
        }
      } finally {
        checkUpdatesBtn.disabled = false;
      }
    })();
  });

  const refreshListOnly = async (): Promise<void> => {
    const scriptsRes = await ctx.sendMessage<{ scripts: UserScriptRecord[] }>('listScripts', {});
    if (scriptsRes.success && Array.isArray(scriptsRes.data?.scripts)) {
      scripts = scriptsRes.data.scripts;
    }
    renderScriptsList();
  };

  const refresh = async (): Promise<void> => {
    const [usRes, scriptsRes] = await Promise.all([
      ctx.sendMessage<{ available: boolean }>('checkUserScripts'),
      ctx.sendMessage<{ scripts: UserScriptRecord[] }>('listScripts', {})
    ]);
    if (usRes.success && typeof usRes.data?.available === 'boolean') {
      userScriptsAvailable = usRes.data.available;
    }
    if (scriptsRes.success && Array.isArray(scriptsRes.data?.scripts)) {
      scripts = scriptsRes.data.scripts;
    }
    renderAllowScriptsBanner();
    renderScriptsList();
  };

  const updateLabels = (): void => {
    heading.textContent = t('settings.section.scripts');
    checkUpdatesBtn.textContent = t('settings.scripts.checkUpdates');
    importUrlLabel.textContent = t('settings.scripts.importUrlLabel');
    importUrlInput.setAttribute('aria-label', t('settings.scripts.importUrlLabel'));
    importUrlInput.placeholder = t('settings.scripts.importUrlPlaceholder');
    importUrlBtn.textContent = t('settings.scripts.importBtn');
    importFileLabel.textContent = t('settings.scripts.importLocal');
    renderAllowScriptsBanner();
    renderScriptsList();
  };

  const hydrate = async (_config: PublicConfigSnapshot): Promise<void> => {
    await refresh();
  };

  updateLabels();

  return {
    id: 'scripts',
    element: section,
    hydrate,
    updateLabels,
    refresh
  };
}
