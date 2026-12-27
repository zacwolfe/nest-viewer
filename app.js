// Bounded maximum for the gap-based presence cadence fallback. An unobserved
// gap must never define the export cadence: a two-record export separated by
// two days yields at most a 1 h nominal interval per record instead of 48 h.
const PRESENCE_CADENCE_FALLBACK_CAP_MS = 60 * 60 * 1000;

// Actor method identifiers for setpoint changes reported through the trait
// snapshot (currentTraits.targetTemperatureSettings). Kept as plain string
// constants so the setpoint-event table can label the actor cell without
// ever emitting 'undefined'.
const HVAC_ACTOR_METHOD_LOCAL = 'HVAC_ACTOR_METHOD_LOCAL';
const HVAC_ACTOR_METHOD_IOS = 'HVAC_ACTOR_METHOD_IOS';

// Timezone-aware helpers so charts and aggregation reflect the thermostat's
// local time (from the data's `time_zone` field) instead of the viewer's
// browser timezone or UTC. Uses Intl so it works in both the main thread and
// the data worker without any extra dependency.
function getZonedParts(ms, timeZone) {
    const dtf = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    const parts = {};
    for (const p of dtf.formatToParts(ms)) {
        if (p.type !== 'literal') parts[p.type] = p.value;
    }
    return {
        year: +parts.year, month: +parts.month, day: +parts.day,
        hour: +parts.hour, minute: +parts.minute, second: +parts.second
    };
}

// Offset (ms) of the zone at the given instant: zoneWallClock - utc.
function getZoneOffsetMs(ms, timeZone) {
    const p = getZonedParts(ms, timeZone);
    const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUTC - ms;
}

// Buckets an instant to the start of its hour/day/week in the given timezone.
// Returns { key, start } where key uniquely identifies the zone bucket and
// start is the real UTC instant of the bucket start (for chart display).
function computeZonedBucket(ms, unit, timeZone) {
    if (unit !== 'hourly' && unit !== 'daily' && unit !== 'weekly') {
        return { key: ms, start: ms };
    }
    const p = getZonedParts(ms, timeZone);
    let wallUTC;
    if (unit === 'hourly') {
        wallUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, 0, 0);
    } else if (unit === 'daily') {
        wallUTC = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0);
    } else { // weekly, Sunday start (matches historical behavior)
        const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
        wallUTC = Date.UTC(p.year, p.month - 1, p.day - dow, 0, 0, 0);
    }
    const offset = getZoneOffsetMs(ms, timeZone);
    return { key: wallUTC, start: wallUTC - offset };
}

class NestDataViewer {
    constructor() {
        this.data = [];
        this.filteredData = [];
        this.charts = {};
        this.temperatureUnit = 'F'; // Default to Fahrenheit
        this.runtimeAggregation = '15min'; // Default aggregation
        // The correlation-chart aggregation default is initialized in
        // setupEventListeners alongside its selector listeners, so the
        // runtime/aggregation selector wiring stays the single source of truth.
        this.timeSeriesData = []; // Cached processed data
        this.isProcessing = false;
        this.dataWorker = null;
        this.updateTimeout = null; // For debouncing
        this.parseStats = null; // Track parsing statistics
        const nestAI = globalThis.NestAI;
        this.aiService = nestAI?.AIService ? new nestAI.AIService() : null;
        this.aiRequestController = null;
        this.aiRequestInFlight = false;
        this.aiKeyVisible = false;
        this.hvacAnalysisRange = '30d';
        this.showCoolingTarget = false;
        this.showHeatingTarget = false;
        this.showSchedCoolingTarget = false;
        this.showSchedHeatingTarget = false;
        this.hideGradualAdjustments = false;
        this.minSetpointDelta = 0.5;
        this.aiAnomalies = [];
        this.uploadCollapsed = false;
        this.storageKey = 'nestViewer.uploadedData.v1';
        this.settingsKey = 'nestViewer.settings.v1';
        this.aiAnalysisKey = 'nestViewer.aiAnalysis.v1';
        this.restoringFromStorage = false;
        this.uploadMode = 'replace';
        this.mergeOnNextParse = false;
        this.uploadWarnings = [];
        this.presenceEvents = [];
        // Plain serializable contract for the setpoint-event table renderer;
        // always an array, never undefined.
        this.renderedSetpointEventTable = [];
        this.setpointEventTableCollapsed = false;
        this.currentTraits = {};
        this.chartExtras = { setpointEvents: [], presenceSpans: [], presenceEvents: [], currentTraits: {} };
        this.filteredChartExtras = { setpointEvents: [], presenceSpans: [], presenceEvents: [], currentTraits: {} };
        // True while filteredChartExtras holds a derived (non-date-range) view,
        // e.g. the reset view clipped to the available HVAC record window.
        // Cleared whenever a fresh full bundle is installed.
        this.derivedExtrasFiltered = false;
        this.activeDateRange = null;
        this.pendingRangeRestore = null;
        this.pendingPresenceEvents = [];
        this.pendingTraits = {};
        this._setpointEventsCache = null;
        this._setpointEventsSource = null;
        this.settings = this.loadSettings();
        this.applyLoadedSettings();
        this.initializeEventListeners();
        this.initializeWorker();
        this.initializeAISection();
        this.restoreAIAnalysis();
        this.restorePersistedData();
    }

    initializeEventListeners() {
        const fileInput = document.getElementById('fileInput');
        fileInput.addEventListener('change', (event) => {
            this.handleUploadFiles(Array.from(event.target.files || []), 'file')
                .catch(error => this.showError(error.message || 'Failed to process uploaded files.'))
                .finally(() => {
                    event.target.value = '';
                });
        });
        const folderInput = document.getElementById('folderInput');
        if (folderInput) {
            const folderLabel = document.querySelector('label[for="folderInput"]');
            // Prefer the File System Access API (supported in Chrome for Android 86+
            // and desktop Chrome/Edge) as it works where webkitdirectory does not.
            if (folderLabel && typeof window.showDirectoryPicker === 'function') {
                folderLabel.addEventListener('click', (event) => {
                    event.preventDefault();
                    window.showDirectoryPicker({ mode: 'read' })
                        .then(dirHandle => this.readDirectoryHandleFiles(dirHandle))
                        .then(files => this.handleUploadFiles(files, 'folder'))
                        .catch(error => {
                            if (error.name !== 'AbortError') {
                                this.showError(error.message || 'Failed to process folder.');
                            }
                        });
                });
            } else {
                // Fall back to the hidden webkitdirectory input for browsers that
                // don't support the File System Access API (Firefox, Safari, etc.).
                folderInput.addEventListener('change', (event) => {
                    this.handleUploadFiles(Array.from(event.target.files || []), 'folder')
                        .catch(error => this.showError(error.message || 'Failed to process uploaded folder.'))
                        .finally(() => {
                            event.target.value = '';
                        });
                });
            }
        }

        // Temperature unit toggle listeners
        const tempUnitInputs = document.querySelectorAll('input[name="tempUnit"]');
        tempUnitInputs.forEach(input => {
            input.addEventListener('change', (event) => {
                this.temperatureUnit = event.target.value;
                this.updateTemperatureUnits();
                if (this.data.length > 0) {
                    this.debouncedUpdate(() => {
                        this.updateStats();
                        // When temperature unit changes, we need to recreate all charts
                        this.recreateChartsWithNewUnits();
                        this.updateAIDataPreview();
                    });
                }
            });
        });

        // Date filter listeners
        document.getElementById('applyFilter').addEventListener('click', () => {
            this.applyDateFilter();
        });

        document.getElementById('resetFilter').addEventListener('click', () => {
            this.resetDateFilter();
        });

        document.getElementById('resetZoom').addEventListener('click', () => {
            this.resetAllChartsZoom();
        });

        document.getElementById('showCoolingTarget').addEventListener('change', (event) => {
            this.showCoolingTarget = event.target.checked;
            this.saveSetting('showCoolingTarget', event.target.checked);
            if (this.charts.temperature) {
                this.updateTemperatureChart();
            }
        });

        document.getElementById('showHeatingTarget').addEventListener('change', (event) => {
            this.showHeatingTarget = event.target.checked;
            this.saveSetting('showHeatingTarget', event.target.checked);
            if (this.charts.temperature) {
                this.updateTemperatureChart();
            }
        });

        // Setpoint-retention controls (Target chart overlays / filtering).
        // Null-safe so stub documents without these controls keep working.
        const schedCoolingEl = document.getElementById('showSchedCoolingTarget');
        if (schedCoolingEl) {
            schedCoolingEl.addEventListener('change', (event) => {
                this.showSchedCoolingTarget = event.target.checked;
                this.saveSetting('showSchedCoolingTarget', event.target.checked);
                if (this.charts && this.charts.target && typeof this.updateTargetChart === 'function') {
                    this.updateTargetChart();
                }
                try {
                    if (typeof this.redrawChartsWithDerivedExtras === 'function') {
                        this.redrawChartsWithDerivedExtras();
                    }
                } catch (err) {
                    // Never let a redraw failure break the toggle handler.
                }
            });
        }

        const schedHeatingEl = document.getElementById('showSchedHeatingTarget');
        if (schedHeatingEl) {
            schedHeatingEl.addEventListener('change', (event) => {
                this.showSchedHeatingTarget = event.target.checked;
                this.saveSetting('showSchedHeatingTarget', event.target.checked);
                if (this.charts && this.charts.target && typeof this.updateTargetChart === 'function') {
                    this.updateTargetChart();
                }
                try {
                    if (typeof this.redrawChartsWithDerivedExtras === 'function') {
                        this.redrawChartsWithDerivedExtras();
                    }
                } catch (err) {
                    // Never let a redraw failure break the toggle handler.
                }
            });
        }

        const hideGradualEl = document.getElementById('hideGradualAdjustments');
        if (hideGradualEl) {
            hideGradualEl.addEventListener('change', (event) => {
                this.hideGradualAdjustments = event.target.checked;
                this.saveSetting('hideGradualAdjustments', event.target.checked);
                // No chart rebuild here: the existing Target chart stays live
                // (legend-hidden series survive); the redraw below repaints it
                // and the setpointMarkers plugin re-reads the current filters.
                try {
                    if (typeof this.renderSetpointEventTable === 'function') {
                        this.renderSetpointEventTable();
                    }
                } catch (err) {
                    // Never let a table render failure break the toggle handler.
                }
                try {
                    if (typeof this.redrawChartsWithDerivedExtras === 'function') {
                        this.redrawChartsWithDerivedExtras();
                    }
                } catch (err) {
                    // Never let a redraw failure break the toggle handler.
                }
            });
        }

        const minDeltaEl = document.getElementById('minSetpointDelta');
        if (minDeltaEl) {
            minDeltaEl.addEventListener('change', (event) => {
                let value = parseFloat(event.target.value);
                if (!Number.isFinite(value) || value < 0) {
                    value = 0.5;
                    event.target.value = '0.5';
                }
                this.minSetpointDelta = value;
                this.saveSetting('minSetpointDelta', value);
                // No chart rebuild here: the existing Target chart stays live
                // (legend-hidden series survive); the redraw below repaints it
                // and the setpointMarkers plugin re-reads the current filters.
                try {
                    if (typeof this.renderSetpointEventTable === 'function') {
                        this.renderSetpointEventTable();
                    }
                } catch (err) {
                    // Never let a table render failure break the toggle handler.
                }
                try {
                    if (typeof this.redrawChartsWithDerivedExtras === 'function') {
                        this.redrawChartsWithDerivedExtras();
                    }
                } catch (err) {
                    // Never let a redraw failure break the toggle handler.
                }
            });
        }

        // Quick filter listeners
        document.querySelectorAll('.quick-filter').forEach(button => {
            button.addEventListener('click', (event) => {
                const days = parseInt(event.target.getAttribute('data-days'));
                this.applyQuickFilter(days);
            });
        });

        // runtimeAggregation listeners with debouncing
        const runtimeAggInputs = document.querySelectorAll('input[name="runtimeAggregation"]');
        runtimeAggInputs.forEach(input => {
            input.addEventListener('change', (event) => {
                this.runtimeAggregation = event.target.value;
                this.saveSetting('runtimeAggregation', event.target.value);
                if (this.data.length > 0) {
                    this.debouncedUpdate(() => {
                        this.refreshRuntimeAggregationCharts();
                    });
                }
            });
        });

        // Correlation aggregation listeners with debouncing
        if (typeof this.correlationAggregation !== 'string') {
            this.correlationAggregation = '15min'; // Default aggregation for correlation chart
        }
        const correlationAggInputs = document.querySelectorAll('input[name="correlationAggregation"]');
        correlationAggInputs.forEach(input => {
            input.addEventListener('change', (event) => {
                this.correlationAggregation = event.target.value;
                this.saveSetting('correlationAggregation', event.target.value);
                if (this.data.length > 0) {
                    this.debouncedUpdate(() => {
                        this.updateCorrelationChart();
                    });
                }
            });
        });

        // Hot temperature threshold listeners with debouncing
        document.getElementById('enableHotThreshold').addEventListener('change', (event) => {
            if (this.data.length > 0) {
                this.debouncedUpdate(() => {
                    this.updateTemperatureChart();
                });
            }
        });

        document.getElementById('hotThreshold').addEventListener('input', (event) => {
            if (this.data.length > 0) {
                this.debouncedUpdate(() => {
                    this.updateTemperatureChart();
                });
            }
        });

        // Help modal listeners
        document.getElementById('helpButton').addEventListener('click', () => {
            document.getElementById('helpModal').style.display = 'block';
        });

        document.getElementById('closeModal').addEventListener('click', () => {
            document.getElementById('helpModal').style.display = 'none';
        });

        // Close modal when clicking outside of it
        window.addEventListener('click', (event) => {
            const modal = document.getElementById('helpModal');
            if (event.target === modal) {
                modal.style.display = 'none';
            }
        });

        // Close modal with Escape key
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                document.getElementById('helpModal').style.display = 'none';
            }
        });

        // Initialize drag and drop
        this.initializeDragAndDrop();

        // Sample data button listener
        document.getElementById('loadSampleData').addEventListener('click', () => {
            this.loadSampleData();
        });

        document.getElementById('clearSavedData').addEventListener('click', () => {
            this.clearPersistedData();
        });

        document.getElementById('downloadData').addEventListener('click', () => {
            this.downloadData();
        });

        document.getElementById('saveApiKey').addEventListener('click', () => {
            this.saveGeminiApiKey();
        });

        document.getElementById('removeApiKey').addEventListener('click', () => {
            this.removeGeminiApiKey();
        });

        document.getElementById('toggleApiKeyVisibility').addEventListener('click', () => {
            this.toggleApiKeyVisibility();
        });

        document.getElementById('analyzeHVACWithAI').addEventListener('click', () => {
            this.analyzeHVACPerformance();
        });

        const hvacAnalysisRange = document.getElementById('hvacAnalysisRange');
        if (hvacAnalysisRange) {
            hvacAnalysisRange.addEventListener('change', (event) => {
                this.hvacAnalysisRange = event.target.value || '30d';
                this.saveSetting('hvacAnalysisRange', this.hvacAnalysisRange);
                this.updateAIDataPreview();
            });
        }

        document.getElementById('cancelAIRequest').addEventListener('click', () => {
            this.cancelAIRequest();
        });

        document.getElementById('toggleAIRaw').addEventListener('click', () => {
            this.toggleAIRaw();
        });

        document.getElementById('toggleUploadSection').addEventListener('click', () => {
            this.setUploadCollapsed(!this.uploadCollapsed);
        });

        // Collapsible setpoint-event table (null-safe: the button may be
        // absent in stub documents used by tests).
        const toggleSetpointEventTableBtn = document.getElementById('toggleSetpointEventTable');
        if (toggleSetpointEventTableBtn && typeof toggleSetpointEventTableBtn.addEventListener === 'function') {
            toggleSetpointEventTableBtn.addEventListener('click', () => {
                this.toggleSetpointEventTable();
            });
        }

        // Row-click zoom for the setpoint-event table: delegated listener so
        // dynamically rendered rows work. Guarded so stub documents/elements
        // in tests never throw.
        const setpointEventBody = document.getElementById('setpointEventTableBody');
        if (setpointEventBody && typeof setpointEventBody.addEventListener === 'function') {
            setpointEventBody.addEventListener('click', (evt) => {
                const target = evt && evt.target ? evt.target : null;
                let row = (target && typeof target.closest === 'function') ? target.closest('tr') : null;
                let tsMs = row && row.dataset ? row.dataset.timestampMs : (target && target.dataset ? target.dataset.timestampMs : null);
                if (!tsMs && evt && evt.currentTarget && evt.currentTarget.dataset) {
                    tsMs = evt.currentTarget.dataset.timestampMs;
                }
                const parsed = Number(tsMs);
                if (!isFinite(parsed)) return;
                this.zoomToSetpointEvent(parsed);
            });
        }

        document.querySelectorAll('input[name="uploadMode"]').forEach(input => {
            input.addEventListener('change', (event) => {
                this.uploadMode = event.target.value === 'merge' ? 'merge' : 'replace';
                this.saveSetting('uploadMode', this.uploadMode);
            });
        });
    }

    initializeWorker() {
        if (typeof Worker !== 'undefined') {
            this.dataWorker = new Worker('dataWorker.js');
            this.dataWorker.onmessage = (e) => {
                this.handleWorkerMessage(e.data);
            };
            this.dataWorker.onerror = (error) => {
                console.error('Worker error:', error);
                this.showError('Error processing data in background worker');
                this.showLoading(false);
                this.isProcessing = false;
            };
        }
    }

    initializeAISection() {
        this.updateApiKeyUI();
        this.updateAIDataPreview();
        this.updateAIActionState();
    }

    getDataForAnalysis() {
        // filteredData is the current active selection; if it's empty, treat that as
        // "no data" (e.g. an empty date-range filter) rather than falling back.
        return Array.isArray(this.filteredData) ? this.filteredData : this.data;
    }

    updateApiKeyUI(message = '') {
        const keyInput = document.getElementById('geminiApiKey');
        const statusElement = document.getElementById('apiKeyStatus');
        const hasKey = this.aiService?.hasApiKey();
        const redactKey = this.aiService?.getRedactedApiKey() || '';

        keyInput.value = '';
        keyInput.placeholder = hasKey ? `Saved (${redactKey})` : 'Paste your Gemini API key';
        statusElement.textContent = message || (hasKey ? 'Gemini API key is saved in local browser storage.' : 'No API key configured.');
        statusElement.style.color = hasKey ? '#0a7f3f' : '#666';
    }

    toggleApiKeyVisibility() {
        const keyInput = document.getElementById('geminiApiKey');
        const toggleButton = document.getElementById('toggleApiKeyVisibility');
        this.aiKeyVisible = !this.aiKeyVisible;
        keyInput.type = this.aiKeyVisible ? 'text' : 'password';
        toggleButton.textContent = this.aiKeyVisible ? 'Hide' : 'Show';
    }

    saveGeminiApiKey() {
        if (!this.aiService) return;
        const keyInput = document.getElementById('geminiApiKey');
        const candidateKey = (keyInput.value || '').trim();

        if (candidateKey.length < 20) {
            this.updateApiKeyUI('Please enter a valid Gemini API key.');
            document.getElementById('apiKeyStatus').style.color = '#c0392b';
            return;
        }

        try {
            this.aiService.saveApiKey(candidateKey);
            this.aiService.clearCache();
            this.updateApiKeyUI('Gemini API key saved locally in this browser.');
            this.updateAIActionState();
        } catch (error) {
            this.updateApiKeyUI(error.message || 'Unable to save API key.');
            document.getElementById('apiKeyStatus').style.color = '#c0392b';
        }
    }

    removeGeminiApiKey() {
        if (!this.aiService) return;
        this.aiService.removeApiKey();
        this.aiService.clearCache();
        this.updateApiKeyUI('Gemini API key removed from browser storage.');
        document.getElementById('apiKeyStatus').style.color = '#666';
        this.updateAIActionState();
    }

    getRecordsInDisplayUnit(records) {
        // Raw Nest records store temperatures in Celsius. Convert the temperature
        // fields to the user's selected display unit so the AI summary matches
        // what is shown on the charts and is explicitly labeled.
        if (this.temperatureUnit !== 'F') {
            return records;
        }
        const tempFields = ['indoor_temp', 'outdoor_temp', 'cooling_target', 'heating_target'];
        return records.map(record => {
            const converted = { ...record };
            tempFields.forEach(field => {
                if (record[field] == null || record[field] === '') return;
                const value = Number(record[field]);
                if (Number.isFinite(value)) {
                    converted[field] = this.celsiusToFahrenheit(value);
                }
            });
            return converted;
        });
    }

    getHVACAnalysisRangeDays() {
        if (this.hvacAnalysisRange === 'all') return null;
        const value = Number.parseInt((this.hvacAnalysisRange || '').replace('d', ''), 10);
        return Number.isFinite(value) && value > 0 ? value : 30;
    }

    getHVACAnalysisWindow() {
        const records = this.getDataForAnalysis();
        if (!records.length) return null;

        const dataStart = new Date(records[0].timestamp);
        const dataEnd = new Date(records[records.length - 1].timestamp);
        const rangeDays = this.getHVACAnalysisRangeDays();
        const analysisStartMs = rangeDays == null
            ? dataStart.getTime()
            : Math.max(dataStart.getTime(), dataEnd.getTime() - (rangeDays * 24 * 60 * 60 * 1000));

        const analysisStart = new Date(analysisStartMs);
        const analysisEnd = dataEnd;
        const truncated = analysisStartMs > dataStart.getTime();
        const recordsForAnalysis = records.filter(record => {
            const time = new Date(record.timestamp).getTime();
            return Number.isFinite(time) && time >= analysisStartMs;
        });

        const spanDays = Math.max(1, Math.ceil((analysisEnd.getTime() - analysisStart.getTime()) / 86400000));
        return {
            dataStart,
            dataEnd,
            analysisStart,
            analysisEnd,
            truncated,
            analyzedCount: recordsForAnalysis.length,
            analysisPeriodDays: spanDays,
            recordsForAnalysis
        };
    }

    getBreakdownLabelForSpanDays(spanDays) {
        const helper = globalThis.NestAI?.getBreakdownGranularityForSpanDays;
        const granularity = helper ? helper(spanDays) : (spanDays <= 31 ? 'daily' : (spanDays <= 420 ? 'weekly' : 'monthly'));
        if (granularity === 'daily') return 'daily';
        if (granularity === 'weekly') return 'weekly';
        if (granularity === 'monthly') return 'monthly';
        return 'quarterly';
    }

    formatAnalysisDate(date) {
        return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    }

    updateHVACAnalysisInfo() {
        const info = document.getElementById('hvacAnalysisInfo');
        if (!info) return;

        const analysisWindow = this.getHVACAnalysisWindow();
        if (!analysisWindow) {
            info.textContent = 'Upload data to analyze HVAC performance.';
            return;
        }

        const startDate = `<span class="analysis-date">${this.escapeHtml(this.formatAnalysisDate(analysisWindow.analysisStart))}</span>`;
        const endDate = `<span class="analysis-date">${this.escapeHtml(this.formatAnalysisDate(analysisWindow.analysisEnd))}</span>`;
        const rangeText = `${startDate} – ${endDate}`;
        const breakdownLabel = this.getBreakdownLabelForSpanDays(analysisWindow.analysisPeriodDays);
        const detail = analysisWindow.truncated
            ? `Analyzes the most recent ${this.getHVACAnalysisRangeDays()} days of the selected data (${rangeText}).`
            : `Analyzes the selected data (${rangeText}).`;
        info.innerHTML = `📊 ${detail} ${analysisWindow.analyzedCount.toLocaleString()} records, summarized ${breakdownLabel}.`;
    }

    escapeHtml(text) {
        return String(text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    updateAIDataPreview() {
        const preview = document.getElementById('aiDataPreview');
        const records = this.getDataForAnalysis();

        this.updateHVACAnalysisInfo();

        const analysisWindow = this.getHVACAnalysisWindow();
        preview.textContent = records.length && analysisWindow
            ? [
                `- ${analysisWindow.analyzedCount.toLocaleString()} records from ${this.formatAnalysisDate(analysisWindow.analysisStart)} to ${this.formatAnalysisDate(analysisWindow.analysisEnd)}${analysisWindow.truncated ? ` (most recent ${this.getHVACAnalysisRangeDays()} days)` : ''}`,
                `- Temperatures in ${this.getTemperatureUnitLabel()}`,
                `- ${this.getBreakdownLabelForSpanDays(analysisWindow.analysisPeriodDays)} period breakdown of runtime and outdoor temperature`,
                '- Cooling & heating cycle metrics',
                '- Temperature performance and setpoint metrics'
            ].join('\n')
            : '- No dataset selected';
    }

    getTemperatureUnitLabel() {
        return this.temperatureUnit === 'F' ? 'Fahrenheit (°F)' : 'Celsius (°C)';
    }

    updateAIActionState(isLoading = false) {
        const hasData = this.getDataForAnalysis().length > 0;
        const hasKey = this.aiService?.hasApiKey();

        document.getElementById('analyzeHVACWithAI').disabled = !hasData || !hasKey || isLoading;
        document.getElementById('cancelAIRequest').style.display = isLoading ? 'inline-block' : 'none';

        // Surface the most relevant prerequisite hint, but only while idle so we
        // don't overwrite an in-progress spinner or a completed result.
        if (!isLoading && !this.aiRequestInFlight) {
            const statusElement = document.getElementById('aiStatus');
            const showingResult = Boolean(this.aiRawOutput);
            if (!hasKey) {
                this.setAIStatus('Configure a Gemini API key to enable AI analysis.', 'info');
            } else if (!hasData) {
                this.setAIStatus('Upload data to enable AI analysis.', 'info');
            } else if (statusElement && !showingResult && this.aiStatusType !== 'error') {
                // Prerequisites met and nothing to report yet — clear stale hints,
                // but leave any error message from the last request visible.
                this.setAIStatus('');
            }
        }
    }

    setAIStatus(message, type = 'info') {
        const statusElement = document.getElementById('aiStatus');
        this.aiStatusType = message ? type : null;
        statusElement.textContent = message;
        statusElement.style.color = type === 'error' ? '#c0392b' : (type === 'success' ? '#0a7f3f' : '#666');
    }

    setAILoading(active, message) {
        const loading = document.getElementById('aiLoading');
        const text = document.getElementById('aiLoadingText');
        if (!loading) return;
        if (text && message) text.textContent = message;
        loading.classList.toggle('active', Boolean(active));
        // While loading, the status line is redundant with the spinner label.
        if (active) {
            this.aiStatusType = null;
            const statusElement = document.getElementById('aiStatus');
            if (statusElement) statusElement.textContent = '';
        }
    }

    setAIOutput(content) {
        const rendered = document.getElementById('aiOutput');
        const raw = document.getElementById('aiOutputRaw');
        const toolbar = document.getElementById('aiOutputToolbar');
        const text = content == null ? '' : String(content);

        this.aiRawOutput = text;
        raw.textContent = text;

        // Pull out any structured anomalies the AI appended so we can both
        // render clean markdown and annotate the charts.
        const parser = globalThis.NestAI?.parseAIAnalysis;
        const parsed = parser ? parser(text) : { markdown: text, anomalies: [] };
        const markdown = parsed.markdown;

        const renderer = globalThis.NestAI?.renderMarkdown;
        rendered.innerHTML = renderer ? renderer(markdown) : '';
        if (!renderer) {
            rendered.textContent = markdown;
        }

        if (toolbar) {
            toolbar.style.display = text ? 'flex' : 'none';
        }
        this.setAIRawVisible(false);
        this.setAIAnomalies(parsed.anomalies);
    }

    setAIRawVisible(visible) {
        this.aiRawVisible = visible;
        const rendered = document.getElementById('aiOutput');
        const raw = document.getElementById('aiOutputRaw');
        const toggle = document.getElementById('toggleAIRaw');
        if (rendered) rendered.style.display = visible ? 'none' : 'block';
        if (raw) raw.style.display = visible ? 'block' : 'none';
        if (toggle) toggle.textContent = visible ? 'View formatted' : 'View raw response';
    }

    toggleAIRaw() {
        this.setAIRawVisible(!this.aiRawVisible);
    }

    setAIAnomalies(anomalies) {
        this.aiAnomalies = Array.isArray(anomalies) ? anomalies : [];
        this.updateAnomalyBanner();
        // Re-render the annotated charts so markers appear/disappear.
        if (this.charts.temperature) this.updateTemperatureChart();
        if (this.charts.runtime) this.updateRuntimeChart();
    }

    clearAIAnomalies() {
        this.setAIAnomalies([]);
    }

    getAnalysisRangeLabel(range) {
        const labels = {
            '30d': 'Most recent 30 days',
            '90d': 'Most recent 90 days',
            '180d': 'Most recent 6 months',
            '365d': 'Most recent 1 year',
            'all': 'All selected data'
        };
        return labels[range] || '';
    }

    saveAIAnalysis() {
        if (!this.aiRawOutput) return;
        try {
            const payload = {
                version: 1,
                output: this.aiRawOutput,
                range: this.hvacAnalysisRange,
                unit: this.getTemperatureUnitLabel(),
                recordCount: this.data.length,
                generatedAt: new Date().toISOString()
            };
            localStorage.setItem(this.aiAnalysisKey, JSON.stringify(payload));
            this.showAIAnalysisMeta(payload, false);
        } catch (error) {
            console.warn('Could not save AI analysis for next visit:', error);
        }
    }

    restoreAIAnalysis() {
        // Only restore a saved analysis when we also have saved data to back it,
        // so we never show an analysis that no longer matches any dataset.
        if (!this.hasPersistedData()) {
            this.clearSavedAIAnalysis();
            return;
        }

        let raw;
        try {
            raw = localStorage.getItem(this.aiAnalysisKey);
        } catch (error) {
            return;
        }
        if (!raw) return;

        let payload;
        try {
            payload = JSON.parse(raw);
        } catch (error) {
            this.clearSavedAIAnalysis();
            return;
        }

        if (!payload || typeof payload.output !== 'string' || !payload.output.trim()) {
            this.clearSavedAIAnalysis();
            return;
        }

        if (typeof payload.range === 'string') {
            this.hvacAnalysisRange = payload.range;
            const el = document.getElementById('hvacAnalysisRange');
            if (el) el.value = payload.range;
        }

        this.setAIOutput(payload.output);
        this.showAIAnalysisMeta(payload, true);
    }

    showAIAnalysisMeta(payload, restored) {
        const el = document.getElementById('aiAnalysisMeta');
        if (!el) return;
        if (!payload || !payload.generatedAt) {
            el.style.display = 'none';
            el.textContent = '';
            return;
        }
        const when = new Date(payload.generatedAt);
        const stamp = Number.isNaN(when.getTime()) ? '' : when.toLocaleString();
        const rangeLabel = this.getAnalysisRangeLabel(payload.range);
        const details = [stamp, rangeLabel].filter(Boolean).join(' · ');
        const prefix = restored ? '💾 Showing your saved analysis' : '💾 Analysis saved';
        el.textContent = `${prefix}${details ? ` (${details})` : ''}. It reloads automatically until you upload new data.`;
        el.style.display = 'block';
    }

    clearSavedAIAnalysis() {
        try {
            localStorage.removeItem(this.aiAnalysisKey);
        } catch (error) {
            console.warn('Could not clear saved AI analysis:', error);
        }
        const el = document.getElementById('aiAnalysisMeta');
        if (el) {
            el.style.display = 'none';
            el.textContent = '';
        }
    }

    updateAnomalyBanner() {
        const banner = document.getElementById('anomalyBanner');
        if (!banner) return;
        const count = this.aiAnomalies.length;
        if (!count) {
            banner.style.display = 'none';
            banner.innerHTML = '';
            return;
        }
        banner.style.display = 'flex';
        banner.innerHTML = '';
        const label = document.createElement('span');
        label.textContent = `📍 ${count} AI-flagged ${count === 1 ? 'range' : 'ranges'} marked on the charts above. Click a ⚠ marker for details.`;
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'anomaly-clear-btn';
        clear.textContent = 'Clear markers';
        clear.addEventListener('click', () => {
            this.hideAnomalyPopover();
            this.clearAIAnomalies();
        });
        banner.appendChild(label);
        banner.appendChild(clear);
    }

    getAnomalySeverityColor(severity, alpha = 1) {
        const colors = {
            high: `rgba(231, 76, 60, ${alpha})`,
            medium: `rgba(243, 156, 18, ${alpha})`,
            low: `rgba(52, 152, 219, ${alpha})`
        };
        return colors[severity] || colors.medium;
    }

    /**
     * Chart.js plugin that shades AI-flagged time ranges and draws a clickable
     * ⚠ marker for each. Marker hitboxes are stored on the chart instance so
     * the shared onClick handler can map a click to an anomaly.
     */
    createAnomalyMarkerPlugin() {
        const viewer = this;
        return {
            id: 'aiAnomalyMarkers',
            afterDatasetsDraw(chart) {
                chart.$anomalyMarkers = [];
                const anomalies = viewer.aiAnomalies;
                if (!anomalies || !anomalies.length) return;

                const xScale = chart.scales.x;
                const area = chart.chartArea;
                if (!xScale || !area) return;

                const ctx = chart.ctx;
                const viewMin = xScale.min;
                const viewMax = xScale.max;

                anomalies.forEach((anomaly) => {
                    // Skip anomalies entirely outside the visible window.
                    if (anomaly.endMs < viewMin || anomaly.startMs > viewMax) return;

                    const startPx = Math.max(area.left, xScale.getPixelForValue(Math.max(anomaly.startMs, viewMin)));
                    const endPx = Math.min(area.right, xScale.getPixelForValue(Math.min(anomaly.endMs, viewMax)));
                    const bandLeft = Math.min(startPx, endPx);
                    const bandRight = Math.max(startPx, endPx);
                    const bandWidth = Math.max(bandRight - bandLeft, 2);

                    ctx.save();
                    // Shaded band over the flagged range.
                    ctx.fillStyle = viewer.getAnomalySeverityColor(anomaly.severity, 0.12);
                    ctx.fillRect(bandLeft, area.top, bandWidth, area.bottom - area.top);

                    // Range edges.
                    ctx.strokeStyle = viewer.getAnomalySeverityColor(anomaly.severity, 0.5);
                    ctx.lineWidth = 1;
                    ctx.setLineDash([4, 4]);
                    ctx.beginPath();
                    ctx.moveTo(bandLeft + 0.5, area.top);
                    ctx.lineTo(bandLeft + 0.5, area.bottom);
                    ctx.moveTo(bandRight - 0.5, area.top);
                    ctx.lineTo(bandRight - 0.5, area.bottom);
                    ctx.stroke();
                    ctx.setLineDash([]);

                    // Clickable marker badge at the top-center of the band.
                    const markerX = (bandLeft + bandRight) / 2;
                    const markerY = area.top + 12;
                    const radius = 11;

                    ctx.beginPath();
                    ctx.arc(markerX, markerY, radius, 0, Math.PI * 2);
                    ctx.fillStyle = viewer.getAnomalySeverityColor(anomaly.severity, 1);
                    ctx.fill();
                    ctx.lineWidth = 2;
                    ctx.strokeStyle = '#ffffff';
                    ctx.stroke();

                    ctx.fillStyle = '#ffffff';
                    ctx.font = 'bold 12px sans-serif';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText('⚠', markerX, markerY + 0.5);
                    ctx.restore();

                    chart.$anomalyMarkers.push({
                        x: markerX,
                        y: markerY,
                        radius: radius + 3,
                        anomaly
                    });
                });
            }
        };
    }

    // Presence background shading plugin (single shading source for all
    // charts). Reads spans from getFilteredChartExtras().presenceSpans and
    // shades only away spans ('auto-away' / 'manual-away'), each with its own
    // tint; 'home' spans are never shaded. Each span is clamped to the chart's
    // x-scale range and spans entirely outside the visible window are skipped,
    // so shading disappears when a filter/zoom range excludes the spans.
    // Defensive: stub charts never throw.
    createPresenceBackgroundPlugin() {
        const viewer = this;
        return {
            id: 'presenceShading',
            beforeDraw(chart) {
                try {
                    if (!chart || !chart.ctx || !chart.chartArea || !chart.scales || !chart.scales.x) return;
                    const extras = viewer.getFilteredChartExtras();
                    const spans = (extras && Array.isArray(extras.presenceSpans)) ? extras.presenceSpans : [];
                    if (!spans.length) return;

                    const ctx = chart.ctx;
                    const area = chart.chartArea;
                    const xScale = chart.scales.x;
                    const viewMin = xScale.min;
                    const viewMax = xScale.max;

                    ctx.save();
                    ctx.beginPath();
                    ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top);
                    ctx.clip();

                    spans.forEach((span) => {
                        if (!span || typeof span !== 'object') return;
                        if (span.state !== 'auto-away' && span.state !== 'manual-away') return;
                        const startMs = span.startMs;
                        const endMs = span.endMs;
                        if (typeof startMs !== 'number' || !isFinite(startMs)) return;
                        if (typeof endMs !== 'number' || !isFinite(endMs)) return;
                        // Skip spans entirely outside the visible window.
                        if (typeof viewMin === 'number' && isFinite(viewMin) && endMs < viewMin) return;
                        if (typeof viewMax === 'number' && isFinite(viewMax) && startMs > viewMax) return;

                        const clampedStart = (typeof viewMin === 'number' && isFinite(viewMin))
                            ? Math.max(startMs, viewMin) : startMs;
                        const clampedEnd = (typeof viewMax === 'number' && isFinite(viewMax))
                            ? Math.min(endMs, viewMax) : endMs;
                        const startPx = xScale.getPixelForValue(clampedStart);
                        const endPx = xScale.getPixelForValue(clampedEnd);
                        if (!isFinite(startPx) || !isFinite(endPx)) return;
                        const left = Math.max(area.left, Math.min(startPx, endPx));
                        const right = Math.min(area.right, Math.max(startPx, endPx));
                        if (right <= left) return;
                        // Distinct hues per presence state: orange for
                        // manual-away, blue for auto-away and home.
                        ctx.fillStyle = span.state === 'manual-away'
                            ? 'rgba(230, 126, 34, 0.14)'
                            : 'rgba(102, 126, 234, 0.12)';
                        ctx.fillRect(left, area.top, right - left, area.bottom - area.top);
                    });

                    ctx.restore();
                } catch (err) {
                    // Never let a rendering hiccup break the chart.
                }
            }
        };
    }

    handleAnomalyClick(event, chart) {
        const markers = chart.$anomalyMarkers;
        if (!markers || !markers.length) return false;

        const rect = chart.canvas.getBoundingClientRect();
        const clientX = event.native ? event.native.clientX : event.clientX;
        const clientY = event.native ? event.native.clientY : event.clientY;
        const x = clientX - rect.left;
        const y = clientY - rect.top;

        // Pick the closest marker within its hit radius.
        let hit = null;
        let bestDist = Infinity;
        markers.forEach((marker) => {
            const dist = Math.hypot(marker.x - x, marker.y - y);
            if (dist <= marker.radius && dist < bestDist) {
                bestDist = dist;
                hit = marker;
            }
        });

        if (!hit) {
            this.hideAnomalyPopover();
            return false;
        }

        this.showAnomalyPopover(hit.anomaly, clientX, clientY);
        return true;
    }

    showAnomalyPopover(anomaly, clientX, clientY) {
        let popover = document.getElementById('anomalyPopover');
        if (!popover) {
            popover = document.createElement('div');
            popover.id = 'anomalyPopover';
            popover.className = 'anomaly-popover';
            document.body.appendChild(popover);
            // Dismiss when clicking elsewhere.
            document.addEventListener('click', (e) => {
                if (!popover.contains(e.target) && !(e.target && e.target.tagName === 'CANVAS')) {
                    this.hideAnomalyPopover();
                }
            });
        }

        const start = new Date(anomaly.startMs);
        const end = new Date(anomaly.endMs);
        const sameInstant = anomaly.startMs === anomaly.endMs;
        const rangeText = sameInstant
            ? `${start.toLocaleString()}`
            : `${start.toLocaleString()} → ${end.toLocaleString()}`;
        const sevLabel = anomaly.severity.charAt(0).toUpperCase() + anomaly.severity.slice(1);

        popover.innerHTML = '';
        const header = document.createElement('div');
        header.className = 'anomaly-popover-header';

        const badge = document.createElement('span');
        badge.className = 'anomaly-popover-badge';
        badge.textContent = sevLabel;
        badge.style.backgroundColor = this.getAnomalySeverityColor(anomaly.severity, 1);

        const title = document.createElement('strong');
        title.textContent = anomaly.title;

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'anomaly-popover-close';
        close.setAttribute('aria-label', 'Close');
        close.textContent = '×';
        close.addEventListener('click', () => this.hideAnomalyPopover());

        header.appendChild(badge);
        header.appendChild(title);
        header.appendChild(close);

        const range = document.createElement('div');
        range.className = 'anomaly-popover-range';
        range.textContent = rangeText;

        popover.appendChild(header);
        popover.appendChild(range);

        if (anomaly.detail) {
            const detail = document.createElement('p');
            detail.className = 'anomaly-popover-detail';
            detail.textContent = anomaly.detail;
            popover.appendChild(detail);
        }

        // Position near the click, then clamp into the viewport.
        popover.style.display = 'block';
        popover.style.visibility = 'hidden';
        const pw = popover.offsetWidth;
        const ph = popover.offsetHeight;
        let left = clientX + 14;
        let top = clientY + 14;
        if (left + pw > window.innerWidth - 8) left = clientX - pw - 14;
        if (left < 8) left = 8;
        if (top + ph > window.innerHeight - 8) top = clientY - ph - 14;
        if (top < 8) top = 8;
        popover.style.left = `${left + window.scrollX}px`;
        popover.style.top = `${top + window.scrollY}px`;
        popover.style.visibility = 'visible';
    }

    hideAnomalyPopover() {
        const popover = document.getElementById('anomalyPopover');
        if (popover) popover.style.display = 'none';
    }

    cancelAIRequest() {
        if (this.aiRequestController) {
            this.aiRequestController.abort();
            this.setAIStatus('AI request canceled.', 'info');
        }
    }

    async runAIRequest(requestCallback) {
        if (!this.aiService) {
            this.setAIStatus('AI service is unavailable in this build.', 'error');
            return;
        }

        if (this.aiRequestInFlight) {
            this.setAIStatus('An AI request is already running. Please wait or cancel it.', 'info');
            return;
        }

        this.aiRequestInFlight = true;
        this.aiRequestController = new AbortController();
        this.updateAIActionState(true);
        this.setAILoading(true);

        try {
            await requestCallback(this.aiRequestController.signal);
            this.setAIStatus('AI analysis complete.', 'success');
        } catch (error) {
            if (error?.name === 'AbortError') {
                this.setAIStatus('AI request canceled.', 'info');
                return;
            }
            this.setAIStatus(error.message || 'AI request failed.', 'error');
        } finally {
            this.aiRequestInFlight = false;
            this.aiRequestController = null;
            this.updateAIActionState(false);
            this.setAILoading(false);
        }
    }

    async analyzeHVACPerformance() {
        const analysisWindow = this.getHVACAnalysisWindow();
        if (!analysisWindow || !analysisWindow.recordsForAnalysis.length) {
            this.setAIStatus('Upload data before running HVAC analysis.', 'error');
            return;
        }

        const recordsForAnalysis = this.getRecordsInDisplayUnit(analysisWindow.recordsForAnalysis);
        const summarizeHVACData = globalThis.NestAI?.summarizeHVACData;
        if (!summarizeHVACData) {
            this.setAIStatus('AI HVAC summarizer is not loaded. Refresh the page and try again.', 'error');
            return;
        }

        const summary = summarizeHVACData(recordsForAnalysis, analysisWindow.analysisPeriodDays, {
            temperatureUnit: this.getTemperatureUnitLabel()
        });

        await this.runAIRequest(async (signal) => {
            this.setAILoading(true, 'Analyzing HVAC performance with Gemini…');
            const output = await this.aiService.analyzeHVAC(summary, {
                cacheKey: `hvac:${JSON.stringify(summary)}`,
                signal
            });
            this.setAIOutput(output);
            this.saveAIAnalysis();
        });
    }

    handleWorkerMessage(message) {
        const { type, data, progress, error, aggregationType, stats } = message;
        
        switch (type) {
            case 'progress':
                this.updateProgress(progress, message.processed, message.total);
                break;
                
            case 'parseComplete':
                this.updateProgressStep('processing');
                if (!Array.isArray(data) || data.length === 0) {
                    // Guard: never commit an empty/invalid parse result.
                    this.mergeOnNextParse = false;
                    this.pendingPresenceEvents = [];
                    this.pendingTraits = {};
                    this.uploadWarnings = [];
                    this.showError('No valid data found in the file');
                    this.showLoading(false);
                    this.isProcessing = false;
                    break;
                }
                if (this.mergeOnNextParse && !this.restoringFromStorage && this.data.length > 0) {
                    this.data = this.mergeWithExistingData(data);
                } else {
                    this.data = this.dedupeHvacRecords(data);
                }
                // A newly adopted dataset invalidates the previously visible
                // window so the following chartDataReady / fallback prepare
                // shows the new dataset's full range. The chartDataReady
                // handler re-applies a range only when one is active or
                // pending, so clearing here is what makes the fresh-upload
                // case fall back to the record-window view instead of
                // restoring a stale window.
                this.activeDateRange = null;
                this.pendingRangeRestore = null;
                this.applyPendingTakeoutMetadata();
                this.filteredData = [...this.data];
                this.parseStats = stats; // Store parsing statistics
                this.showValidationWarning(); // Show warning if there were skipped lines
                // A fresh upload/sample load invalidates any previously saved analysis.
                if (!this.restoringFromStorage) {
                    this.clearSavedAIAnalysis();
                    this.setAIOutput('');
                }
                this.updateAIDataPreview();
                this.updateAIActionState();
                this.persistCurrentData();
                this.mergeOnNextParse = false;
                if (this.uploadWarnings.length > 0) {
                    this.showUploadNotice(this.uploadWarnings.join(' '));
                } else {
                    this.hideUploadNotice();
                }
                this.uploadWarnings = [];
                // Use setTimeout to allow UI to update before heavy processing
                setTimeout(() => {
                    this.prepareChartData();
                }, 10);
                break;
                
            case 'chartDataReady':
                this.updateProgressStep('stats');
                this.timeSeriesData = data;
                // Capture the range that is active *before* the extras install
                // clears it, so a range survives every reply — not just the
                // first one carrying a pendingRangeRestore payload.
                const activeBefore = (this.activeDateRange && (typeof this.activeDateRange.startMs === 'number' || typeof this.activeDateRange.endMs === 'number'))
                    ? { startMs: this.activeDateRange.startMs, endMs: this.activeDateRange.endMs }
                    : null;
                this.installInitialChartExtras({
                    setpointEvents: message.setpointEvents || [],
                    presenceSpans: message.presenceSpans || [],
                    presenceEvents: message.presenceEvents || this.presenceEvents || [],
                    currentTraits: message.currentTraits || this.currentTraits || {}
                });

                // Re-apply the pending range from a unit-toggle rebuild (which
                // takes precedence) or the range that was active before this
                // reply, so the session's active date range and derived extras
                // view survive the chartDataReady reset. Always clear the
                // pending field so it can never leak into a later load.
                const rangeToRestore = this.pendingRangeRestore || activeBefore;
                const { startMs, endMs } = rangeToRestore || {};
                if (rangeToRestore && (Number.isFinite(startMs) || Number.isFinite(endMs))) {
                    this.activeDateRange = { startMs, endMs };
                    const rangeFiltered = this.data.filter(record =>
                        (!Number.isFinite(startMs) || record.timestamp >= new Date(startMs)) &&
                        (!Number.isFinite(endMs) || record.timestamp <= new Date(endMs))
                    );
                    this.filteredData = rangeFiltered.length > 0 ? rangeFiltered : [...this.data];
                    this.filteredChartExtras = this.filterDerivedExtras(startMs, endMs);
                    this.derivedExtrasFiltered = true;
                }
                this.pendingRangeRestore = null;

                // Break up the work into smaller chunks
                setTimeout(() => {
                    this.setupDateFilter();
                    this.updateStats();
                    this.updateProgressStep('charts');
                    
                    // Show sections immediately, then create charts
                    setTimeout(() => {
                        this.showSections();
                        this.createChartsProgressively();
                    }, 10);
                }, 10);
                break;
                
            case 'runtimeAggregated':
                this.updateRuntimeChartWithData(data, aggregationType);
                // Gate-2 invariant (a): handling a worker runtimeAggregated
                // message must never post aggregateRuntime back to the worker
                // (no request/response loop). Rebuild ONLY the presence chart
                // from the current filtered time series. updatePresenceChart()
                // never posts aggregateRuntime, so this cannot re-enter the
                // worker and loop; refreshRuntimeAggregationCharts() must not
                // be restored here.
                if (typeof this.updatePresenceChart === 'function') {
                    this.updatePresenceChart();
                }
                break;
                
            case 'temperatureAggregated':
                this.updateCorrelationChartWithData(data, aggregationType);
                break;
                
            case 'error':
                console.error('Worker error:', error);
                this.showError(`Error processing data: ${error}`);
                this.showLoading(false);
                this.isProcessing = false;
                break;
        }
    }

    debouncedUpdate(callback, delay = 300) {
        if (this.updateTimeout) {
            clearTimeout(this.updateTimeout);
        }
        this.updateTimeout = setTimeout(callback, delay);
    }

    updateProgress(progress, processed, total) {
        const loadingElement = document.getElementById('loading');
        if (loadingElement.classList.contains('show')) {
            loadingElement.innerHTML = `
                <p>🔄 Processing your data...</p>
                <p>Progress: ${progress}% (${processed.toLocaleString()} / ${total.toLocaleString()} lines)</p>
                <div style="width: 100%; background: #f0f0f0; border-radius: 10px; margin: 10px 0;">
                    <div style="width: ${progress}%; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); height: 20px; border-radius: 10px; transition: width 0.3s ease;"></div>
                </div>
            `;
        }
    }

    updateProgressStep(step, substep = '') {
        const loadingElement = document.getElementById('loading');
        if (loadingElement.classList.contains('show')) {
            const steps = {
                'parsing': '📄 Parsing data...',
                'processing': '⚡ Processing chart data...',
                'stats': '📊 Calculating statistics...',
                'charts': '📈 Creating charts...',
                'complete': '✅ Ready!'
            };
            
            const stepText = steps[step] || step;
            const substepText = substep ? `<br><small>${substep}</small>` : '';
            
            loadingElement.innerHTML = `
                <p>${stepText}${substepText}</p>
                <div style="width: 100%; background: #f0f0f0; border-radius: 10px; margin: 10px 0;">
                    <div style="width: 100%; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); height: 20px; border-radius: 10px; animation: pulse 1.5s ease-in-out infinite;"></div>
                </div>
                <style>
                    @keyframes pulse {
                        0% { opacity: 0.6; }
                        50% { opacity: 1; }
                        100% { opacity: 0.6; }
                    }
                </style>
            `;
        }
    }

    initializeDragAndDrop() {
        const dropZone = document.getElementById('dropZone');
        const fileInput = document.getElementById('fileInput');

        if (!dropZone) return;

        // Prevent default drag behaviors
        ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
            dropZone.addEventListener(eventName, this.preventDefaults, false);
            document.body.addEventListener(eventName, this.preventDefaults, false);
        });

        // Highlight drop zone when item is dragged over it
        ['dragenter', 'dragover'].forEach(eventName => {
            dropZone.addEventListener(eventName, () => this.highlight(dropZone), false);
        });

        ['dragleave', 'drop'].forEach(eventName => {
            dropZone.addEventListener(eventName, () => this.unhighlight(dropZone), false);
        });

        // Handle dropped files
        dropZone.addEventListener('drop', (e) => {
            this.handleDrop(e).catch(error => {
                this.showError(error.message || 'Failed to process dropped files.');
            });
        }, false);

        // Make the entire drop zone clickable, but not when clicking the label
        dropZone.addEventListener('click', (e) => {
            // Don't trigger if clicking on the label (it already triggers the file input)
            if (e.target.tagName.toLowerCase() !== 'label') {
                fileInput.click();
            }
        }, false);
    }

    preventDefaults(e) {
        e.preventDefault();
        e.stopPropagation();
    }

    highlight(element) {
        element.classList.add('dragover');
    }

    unhighlight(element) {
        element.classList.remove('dragover');
    }

    async handleDrop(e) {
        const files = await this.getDroppedFiles(e.dataTransfer);
        if (!files.length) {
            return;
        }
        await this.handleUploadFiles(files, 'drop');
    }

    async getDroppedFiles(dataTransfer) {
        if (!dataTransfer) return [];

        const items = Array.from(dataTransfer.items || []);
        const hasEntries = items.some(item => item && typeof item.webkitGetAsEntry === 'function');

        if (hasEntries) {
            const files = [];
            for (const item of items) {
                if (!item || typeof item.webkitGetAsEntry !== 'function') continue;
                const entry = item.webkitGetAsEntry();
                if (!entry) continue;
                const entryFiles = await this.readDroppedEntryFiles(entry);
                files.push(...entryFiles);
            }
            if (files.length) {
                return files;
            }
        }

        return Array.from(dataTransfer.files || []);
    }

    async readDroppedEntryFiles(entry) {
        if (!entry) return [];
        if (entry.isFile) {
            const file = await new Promise((resolve, reject) => {
                entry.file(resolve, reject);
            });
            return file ? [file] : [];
        }
        if (!entry.isDirectory) return [];

        const files = [];
        const reader = entry.createReader();
        let keepReading = true;

        while (keepReading) {
            const entries = await new Promise((resolve, reject) => {
                reader.readEntries(resolve, reject);
            });
            if (!entries.length) {
                keepReading = false;
                continue;
            }
            for (const child of entries) {
                const childFiles = await this.readDroppedEntryFiles(child);
                files.push(...childFiles);
            }
        }

        return files;
    }

    async readDirectoryHandleFiles(dirHandle) {
        const files = [];
        for await (const entry of dirHandle.values()) {
            if (entry.kind === 'file') {
                files.push(await entry.getFile());
            } else if (entry.kind === 'directory') {
                const childFiles = await this.readDirectoryHandleFiles(entry);
                files.push(...childFiles);
            }
        }
        return files;
    }

    loadSettings() {
        try {
            const raw = localStorage.getItem(this.settingsKey);
            if (!raw) return {};
            const parsed = JSON.parse(raw);
            return (parsed && typeof parsed === 'object') ? parsed : {};
        } catch (error) {
            console.warn('Could not load saved settings:', error);
            return {};
        }
    }

    saveSetting(key, value) {
        this.settings[key] = value;
        try {
            localStorage.setItem(this.settingsKey, JSON.stringify(this.settings));
        } catch (error) {
            console.warn('Could not save settings:', error);
        }
    }

    applyLoadedSettings() {
        const s = this.settings || {};

        if (typeof s.showCoolingTarget === 'boolean') {
            this.showCoolingTarget = s.showCoolingTarget;
            const el = document.getElementById('showCoolingTarget');
            if (el) el.checked = s.showCoolingTarget;
        }

        if (typeof s.showHeatingTarget === 'boolean') {
            this.showHeatingTarget = s.showHeatingTarget;
            const el = document.getElementById('showHeatingTarget');
            if (el) el.checked = s.showHeatingTarget;
        }

        if (typeof s.showSchedCoolingTarget === 'boolean') {
            this.showSchedCoolingTarget = s.showSchedCoolingTarget;
            const el = document.getElementById('showSchedCoolingTarget');
            if (el) el.checked = s.showSchedCoolingTarget;
        }

        if (typeof s.showSchedHeatingTarget === 'boolean') {
            this.showSchedHeatingTarget = s.showSchedHeatingTarget;
            const el = document.getElementById('showSchedHeatingTarget');
            if (el) el.checked = s.showSchedHeatingTarget;
        }

        if (typeof s.hideGradualAdjustments === 'boolean') {
            this.hideGradualAdjustments = s.hideGradualAdjustments;
            const el = document.getElementById('hideGradualAdjustments');
            if (el) el.checked = s.hideGradualAdjustments;
        }

        if (s.minSetpointDelta !== undefined && s.minSetpointDelta !== null) {
            const parsed = parseFloat(s.minSetpointDelta);
            if (Number.isFinite(parsed)) {
                this.minSetpointDelta = Math.max(0, parsed);
                const el = document.getElementById('minSetpointDelta');
                if (el) el.value = String(this.minSetpointDelta);
            }
        }

        if (typeof s.runtimeAggregation === 'string') {
            this.runtimeAggregation = s.runtimeAggregation;
            const el = document.querySelector(`input[name="runtimeAggregation"][value="${s.runtimeAggregation}"]`);
            if (el) el.checked = true;
        }

        if (typeof s.correlationAggregation === 'string') {
            this.correlationAggregation = s.correlationAggregation;
            const el = document.querySelector(`input[name="correlationAggregation"][value="${s.correlationAggregation}"]`);
            if (el) el.checked = true;
        }

        if (typeof s.hvacAnalysisRange === 'string') {
            this.hvacAnalysisRange = s.hvacAnalysisRange;
            const el = document.getElementById('hvacAnalysisRange');
            if (el) el.value = s.hvacAnalysisRange;
        }

        if (typeof s.uploadMode === 'string') {
            this.uploadMode = s.uploadMode === 'merge' ? 'merge' : 'replace';
            const el = document.querySelector(`input[name="uploadMode"][value="${this.uploadMode}"]`);
            if (el) el.checked = true;
        }
    }

    hasSessionMetadata() {
        return (Array.isArray(this.presenceEvents) && this.presenceEvents.length > 0)
            || (this.currentTraits && typeof this.currentTraits === 'object' && Object.keys(this.currentTraits).length > 0);
    }

    async persistCurrentData() {
        // The restore lifecycle clears `restoringFromStorage` explicitly, so this
        // guard only ever skips genuinely empty/pending-restore writes. A session
        // with metadata only (no HVAC records) must still be persisted.
        if (this.restoringFromStorage || (this.data.length === 0 && !this.hasSessionMetadata())) {
            this.updateClearSavedDataButton();
            return;
        }

        try {
            const payload = await this.buildPersistPayload();
            localStorage.setItem(this.storageKey, payload);
        } catch (error) {
            console.warn('Could not save uploaded data for next visit:', error);
            this.showError('Unable to save dataset to browser storage. Your data is still available for this session.');
            try {
                localStorage.removeItem(this.storageKey);
            } catch (_) { /* ignore */ }
        }

        this.updateClearSavedDataButton();
    }

    async buildPersistPayload() {
        const presenceUtils = globalThis.PresenceUtils;
        let basePayload;

        if (presenceUtils && typeof presenceUtils.serializePersistedState === 'function') {
            basePayload = presenceUtils.serializePersistedState({
                data: this.data,
                presenceEvents: this.presenceEvents,
                currentTraits: this.currentTraits
            });
        } else {
            const serialized = this.data.map(record => ({
                ...record,
                timestamp: new Date(record.timestamp).toISOString()
            }));

            basePayload = {
                version: 2,
                savedAt: new Date().toISOString(),
                recordCount: serialized.length,
                data: serialized,
                presenceEvents: Array.isArray(this.presenceEvents) ? this.presenceEvents.slice() : [],
                currentTraits: (this.currentTraits && typeof this.currentTraits === 'object') ? this.currentTraits : {}
            };
        }

        if (typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined') {
            const compressed = await this.gzipToBase64(JSON.stringify(basePayload.data));
            return JSON.stringify({
                ...basePayload,
                encoding: 'gzip-base64',
                data: compressed
            });
        }

        return JSON.stringify({
            ...basePayload,
            encoding: 'json',
            data: basePayload.data
        });
    }

    async restorePersistedData() {
        let payload;
        try {
            payload = localStorage.getItem(this.storageKey);
        } catch (error) {
            console.warn('Could not access saved data:', error);
            return;
        }

        if (!payload) {
            this.updateClearSavedDataButton();
            return;
        }

        let parsed;
        try {
            parsed = JSON.parse(payload);
        } catch (error) {
            console.warn('Saved data was corrupt and will be cleared:', error);
            this.clearPersistedData();
            return;
        }

        if (!parsed) {
            this.clearPersistedData();
            return;
        }

        this.updateClearSavedDataButton();

        if (this.isProcessing) return;

        try {
            let payloadForRestore = parsed;

            if (parsed.encoding === 'gzip-base64' && typeof parsed.data === 'string') {
                const json = await this.gunzipFromBase64(parsed.data);
                const decompressed = JSON.parse(json);
                if (!Array.isArray(decompressed)) {
                    throw new Error('Compressed saved data is invalid.');
                }
                payloadForRestore = { ...parsed, encoding: 'json', data: decompressed };
            }

            const presenceUtils = globalThis.PresenceUtils;
            let state = null;

            if (presenceUtils && typeof presenceUtils.deserializePersistedState === 'function') {
                state = presenceUtils.deserializePersistedState(payloadForRestore);
            }

            if (!state) {
                // Fallback when PresenceUtils is unavailable: previous
                // version-2 / version-1 handling.
                if (parsed.version === 2) {
                    const restoredData = await this.restoreVersionTwoPayload(parsed);
                    state = {
                        data: restoredData,
                        presenceEvents: Array.isArray(parsed.presenceEvents) ? parsed.presenceEvents : [],
                        currentTraits: (parsed.currentTraits && typeof parsed.currentTraits === 'object') ? parsed.currentTraits : {},
                        migrated: false
                    };
                } else if (parsed.version === 1 && typeof parsed.text === 'string' && parsed.text.trim()) {
                    state = {
                        data: this.parseJSONL(parsed.text),
                        presenceEvents: [],
                        currentTraits: {},
                        migrated: true
                    };
                } else {
                    throw new Error('Saved data format is not supported.');
                }
            }

            const hasRestoredMetadata = (Array.isArray(state && state.presenceEvents) && state.presenceEvents.length > 0)
                || (state && state.currentTraits && typeof state.currentTraits === 'object' && Object.keys(state.currentTraits).length > 0);

            if (!state || !Array.isArray(state.data) || (state.data.length === 0 && !hasRestoredMetadata)) {
                throw new Error('Saved data is empty.');
            }

            this.restoringFromStorage = true;
            this.showLoading(true);
            this.hideError();
            this.isProcessing = true;

            this.data = this.mergeWithExistingData(state.data);
            this.presenceEvents = presenceUtils && typeof presenceUtils.mergePresenceEvents === 'function'
                ? presenceUtils.mergePresenceEvents(state.presenceEvents || [], [])
                : (Array.isArray(state.presenceEvents) ? state.presenceEvents.slice() : []);
            this.currentTraits = (state.currentTraits && typeof state.currentTraits === 'object') ? state.currentTraits : {};

            if (state.migrated) {
                console.info('Migrated legacy saved data to the current session format.');
            }

            this.invalidateSetpointEvents();
            this.filteredData = [...this.data];
            this.parseStats = null;
            this.hideValidationWarning();
            this.updateAIDataPreview();
            this.updateAIActionState();
            this.updateClearSavedDataButton();

            if (this.data.length > 0) {
                // The restore is complete: clear the restore flag before starting the
                // chart pipeline so the fallback's persistCurrentData() writes the
                // restored payload instead of being swallowed.
                this.restoringFromStorage = false;
                this.startChartPipeline();
            } else {
                // Metadata-only session: finish the restore without starting the
                // chart pipeline (there are no HVAC records to chart).
                this.restoringFromStorage = false;
                this.showLoading(false);
                this.isProcessing = false;
            }
        } catch (error) {
            console.warn('Failed to restore saved data:', error);
            this.restoringFromStorage = false;
            this.isProcessing = false;
            this.showLoading(false);
            this.clearPersistedData();
        }
    }

    async restoreVersionTwoPayload(payload) {
        // Thin wrapper kept for backwards compatibility; the unified
        // restorePersistedData() path is the primary code path.
        if (payload.encoding === 'json' && Array.isArray(payload.data)) {
            return this.normalizeRestoredRecords(payload.data);
        }

        if (payload.encoding === 'gzip-base64' && typeof payload.data === 'string') {
            const json = await this.gunzipFromBase64(payload.data);
            const parsed = JSON.parse(json);
            if (!Array.isArray(parsed)) {
                throw new Error('Compressed saved data is invalid.');
            }
            return this.normalizeRestoredRecords(parsed);
        }

        throw new Error('Unsupported saved data encoding.');
    }

    normalizeRestoredRecords(records) {
        return records
            .map(record => ({
                ...record,
                timestamp: new Date(record.timestamp || record.interval_start)
            }))
            .filter(record => !Number.isNaN(record.timestamp.getTime()));
    }

    async gzipToBase64(text) {
        const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
        const compressed = await new Response(stream).arrayBuffer();
        return this.arrayBufferToBase64(compressed);
    }

    async gunzipFromBase64(base64) {
        const compressed = this.base64ToArrayBuffer(base64);
        const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
        return await new Response(stream).text();
    }

    arrayBufferToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        return btoa(binary);
    }

    base64ToArrayBuffer(base64) {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes.buffer;
    }

    clearPersistedData() {
        try {
            localStorage.removeItem(this.storageKey);
        } catch (error) {
            console.warn('Could not clear saved data:', error);
        }
        this.clearSavedAIAnalysis();
        this.updateClearSavedDataButton();
    }

    hasPersistedData() {
        try {
            return !!localStorage.getItem(this.storageKey);
        } catch (error) {
            return false;
        }
    }

    updateClearSavedDataButton() {
        const button = document.getElementById('clearSavedData');
        if (!button) return;
        button.style.display = this.hasPersistedData() ? 'inline-block' : 'none';
        this.updateDownloadButton();
    }

    updateDownloadButton() {
        const button = document.getElementById('downloadData');
        if (!button) return;
        button.style.display = this.data.length > 0 ? 'inline-block' : 'none';
    }

    downloadData() {
        if (!this.data.length) {
            this.showError('There is no data to download yet. Upload a file or try the sample data first.');
            return;
        }

        const jsonl = this.data
            .map(record => {
                const { timestamp, ...rest } = record;
                return JSON.stringify(rest);
            })
            .join('\n');

        const blob = new Blob([jsonl], { type: 'application/x-ndjson' });
        const url = URL.createObjectURL(blob);
        const stamp = new Date().toISOString().slice(0, 10);
        const link = document.createElement('a');
        link.href = url;
        link.download = `nest-hvac-runtime-${stamp}.jsonl`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    }

    async loadSampleData() {
        if (this.isProcessing) return;

        // Snapshot active session metadata so it can be restored if the fetch fails.
        const previous = {
            presenceEvents: Array.isArray(this.presenceEvents)
                ? JSON.parse(JSON.stringify(this.presenceEvents))
                : [],
            currentTraits: JSON.parse(JSON.stringify(this.currentTraits || {}))
        };

        this.hideUploadNotice();

        this.showLoading(true);
        this.hideError();
        this.isProcessing = true;

        try {
            const response = await fetch('HvacRuntime_demo.jsonl');
            
            if (!response.ok) {
                throw new Error(`Failed to load sample data: ${response.status}`);
            }
            
            const text = await response.text();

            // Reset staging slots and merge flag only; active metadata is reset
            // on the successful path (worker: applyPendingTakeoutMetadata, else below).
            this.mergeOnNextParse = false;
            this.pendingPresenceEvents = [];
            this.pendingTraits = {};

            if (this.dataWorker) {
                this.dataWorker.postMessage({
                    type: 'parseJSONL',
                    data: { text: text }
                });
            } else {
                // Fallback for browsers without Worker support
                const records = this.parseJSONL(text);
                if (!Array.isArray(records) || records.length === 0) {
                    throw new Error('No valid data found in the file');
                }
                // Commit the session only after the parsed records validate.
                this.presenceEvents = [];
                this.currentTraits = {};
                this.invalidateSetpointEvents();
                this.data = this.dedupeHvacRecords(records);
                this.prepareChartDataFallback();
            }
            
        } catch (error) {
            // Restore the previously displayed session metadata; this.data is left untouched.
            this.presenceEvents = previous.presenceEvents;
            this.currentTraits = previous.currentTraits;
            this.pendingPresenceEvents = [];
            this.pendingTraits = {};
            this.invalidateSetpointEvents();
            console.error('Error loading sample data:', error);
            this.showError(`Failed to load sample data: ${error.message}`);
            this.showLoading(false);
            this.isProcessing = false;
        }
    }

    async handleUploadFiles(files, source = 'file') {
        if (!files?.length || this.isProcessing) return;

        this.showLoading(true);
        this.hideError();
        this.hideUploadNotice();
        this.isProcessing = true;
        this.updateProgressStep('parsing', 'Discovering upload contents...');
        this.uploadWarnings = [];

        try {
            const uploadInput = await this.prepareUploadInput(files, source);
            const hasExistingSession = this.data.length > 0 || this.hasSessionMetadata();
            this.mergeOnNextParse = this.uploadMode === 'merge' && hasExistingSession;
            this.uploadWarnings = uploadInput.warnings || [];
            this.pendingPresenceEvents = uploadInput.presenceEvents || [];
            this.pendingTraits = uploadInput.traits || {};

            const hasHvacText = typeof uploadInput.text === 'string' && uploadInput.text.trim().length > 0;
            const hasMetadata = (this.pendingPresenceEvents.length > 0) || (Object.keys(this.pendingTraits).length > 0);

            if (!hasHvacText && hasMetadata) {
                // Metadata-only upload (e.g. a standalone structuremode.jsonl or trait
                // file): apply the parsed metadata without touching the existing HVAC
                // records or dispatching an empty parse to the worker.
                await this.applyMetadataOnlyUpload();
                return;
            }

            if (hasHvacText) {
                if (this.dataWorker) {
                    this.dataWorker.postMessage({
                        type: 'parseJSONL',
                        data: { text: uploadInput.text }
                    });
                } else {
                    // Fallback for browsers without Worker support. Parse into a
                    // local first so merge mode still sees the previous dataset.
                    const incoming = this.parseJSONL(uploadInput.text);
                    this.data = this.mergeOnNextParse ? this.mergeWithExistingData(incoming) : this.dedupeHvacRecords(incoming);
                    this.applyPendingTakeoutMetadata();
                    this.prepareChartDataFallback();
                }
            } else {
                // Nothing parseable and nothing to stage: finish cleanly.
                this.mergeOnNextParse = false;
                this.showLoading(false);
                this.isProcessing = false;
            }
            
        } catch (error) {
            this.showError(error.message);
            this.showLoading(false);
            this.isProcessing = false;
            this.mergeOnNextParse = false;
            this.uploadWarnings = [];
            this.pendingPresenceEvents = [];
            this.pendingTraits = {};
        }
    }

    validateFile(file) {
        const maxFileSize = 100 * 1024 * 1024; // 100MB
        
        // Check file size
        if (file.size > maxFileSize) {
            return `File is too large (${(file.size / 1024 / 1024).toFixed(2)}MB). Maximum size is 100MB.`;
        }
        
        // Check file extension
        const fileName = file.name.toLowerCase();
        if (!fileName.endsWith('.jsonl') && !fileName.endsWith('.json') && !fileName.endsWith('.zip')) {
            return `Invalid file format. Expected .jsonl or .zip file, but got ${file.name}. Please upload a file exported from Google Takeout containing your Nest HVAC runtime data.`;
        }
        
        // Warn if uploading a .json file (usually wrong format)
        if (fileName.endsWith('.json') && !fileName.endsWith('.jsonl')) {
            return `You selected a .json file, but this tool requires a .jsonl file (JSON Lines format). If you exported from Google Takeout, look for the file named "HvacRuntime.jsonl" in the Nest data folder.`;
        }
        
        return null; // No validation error
    }

    async prepareUploadInput(files, source) {
        const validFiles = files.filter(file => file && file.size > 0);
        if (!validFiles.length) {
            throw new Error('No readable files were found in your upload.');
        }

        const validationErrors = validFiles
            .map(file => this.validateFile(file))
            .filter(Boolean);
        if (validationErrors.length === validFiles.length) {
            throw new Error(validationErrors[0]);
        }

        const zipFiles = validFiles.filter(file => file.name.toLowerCase().endsWith('.zip'));
        if (zipFiles.length > 1) {
            throw new Error('Please upload one zip archive at a time.');
        }
        if (zipFiles.length === 1 && validFiles.length > 1) {
            throw new Error('Upload a zip archive by itself, or upload files/folders without a zip.');
        }

        if (zipFiles.length === 1) {
            this.updateProgressStep('parsing', 'Extracting zip archive...');
            return this.prepareZipUploadInput(zipFiles[0]);
        }

        this.updateProgressStep('parsing', source === 'folder' || validFiles.length > 1 ? 'Reading folder contents...' : 'Reading uploaded file...');
        return this.prepareFileListUploadInput(validFiles);
    }

    async prepareFileListUploadInput(files) {
        const jsonlCandidates = files.filter(file => file.name.toLowerCase().endsWith('.jsonl'));
        const unsupportedFiles = files.filter(file => !file.name.toLowerCase().endsWith('.jsonl'));

        if (!jsonlCandidates.length) {
            throw new Error('No .jsonl data files were found. Upload the Nest HVAC runtime JSONL file (often named HvacRuntime.jsonl).');
        }

        const prioritized = this.prioritizeRuntimeFiles(jsonlCandidates);
        const textParts = [];
        let presenceEvents = [];
        let traits = {};
        const unknownFiles = [];
        const utils = globalThis.PresenceUtils;

        for (const file of prioritized) {
            const role = this.classifyTakeoutFile(this.getUploadFileLabel(file));
            const text = await this.readFile(file);
            const readable = typeof text === 'string' && text.trim();

            if (role === 'hvac') {
                if (readable) textParts.push(text.trim());
            } else if (role === 'presence') {
                if (readable && utils && typeof utils.parsePresenceEvents === 'function') {
                    presenceEvents = utils.mergePresenceEvents(presenceEvents, utils.parsePresenceEvents(text));
                }
            } else if (role.startsWith('trait:')) {
                if (readable && utils && typeof utils.parseTraitSnapshot === 'function') {
                    const traitKey = role.slice('trait:'.length);
                    const snapshot = utils.parseTraitSnapshot(text);
                    if (snapshot && typeof snapshot === 'object') {
                        traits = Object.assign({}, traits, { [traitKey]: snapshot });
                    }
                }
            } else {
                unknownFiles.push(file);
            }
        }

        if (!textParts.length && !presenceEvents.length && !Object.keys(traits).length) {
            throw new Error('No readable JSONL content was found in the selected files.');
        }

        return {
            text: textParts.join('\n'),
            warnings: this.buildUnsupportedFileWarnings([...unsupportedFiles, ...unknownFiles]),
            presenceEvents,
            traits
        };
    }

    async prepareZipUploadInput(zipFile) {
        if (!window.JSZip) {
            throw new Error('Zip support is unavailable because JSZip failed to load. Check your connection and try again.');
        }

        const zip = await window.JSZip.loadAsync(await this.readFileAsArrayBuffer(zipFile));
        const entries = [];
        zip.forEach((relativePath, entry) => {
            if (!entry.dir) {
                entries.push(entry);
            }
        });

        const jsonlEntries = entries.filter(entry => entry.name.toLowerCase().endsWith('.jsonl'));
        if (!jsonlEntries.length) {
            throw new Error('No .jsonl files were found in the zip archive. Use a Google Takeout archive that contains Nest HVAC runtime JSONL data.');
        }

        const prioritized = this.prioritizeRuntimeFiles(jsonlEntries);
        const textParts = [];
        let presenceEvents = [];
        let traits = {};
        const unknownEntries = [];
        const utils = globalThis.PresenceUtils;

        for (const entry of prioritized) {
            const role = this.classifyTakeoutFile(entry.name);
            const text = await entry.async('string');
            const readable = typeof text === 'string' && text.trim();

            if (role === 'hvac') {
                if (readable) textParts.push(text.trim());
            } else if (role === 'presence') {
                if (readable && utils && typeof utils.parsePresenceEvents === 'function') {
                    presenceEvents = utils.mergePresenceEvents(presenceEvents, utils.parsePresenceEvents(text));
                }
            } else if (role.startsWith('trait:')) {
                if (readable && utils && typeof utils.parseTraitSnapshot === 'function') {
                    const traitKey = role.slice('trait:'.length);
                    const snapshot = utils.parseTraitSnapshot(text);
                    if (snapshot && typeof snapshot === 'object') {
                        traits = Object.assign({}, traits, { [traitKey]: snapshot });
                    }
                }
            } else {
                unknownEntries.push(entry);
            }
        }

        if (!textParts.length && !presenceEvents.length && !Object.keys(traits).length) {
            throw new Error('No readable JSONL content was found in the zip archive.');
        }

        const unsupported = [
            ...entries.filter(entry => !entry.name.toLowerCase().endsWith('.jsonl')),
            ...unknownEntries
        ];
        return {
            text: textParts.join('\n'),
            warnings: this.buildUnsupportedFileWarnings(unsupported.map(entry => ({ name: entry.name }))),
            presenceEvents,
            traits
        };
    }

    prioritizeRuntimeFiles(files) {
        const rank = (name) => {
            const lower = name.toLowerCase();
            if (lower.endsWith('hvacruntime.jsonl')) return 0;
            if (lower.includes('hvac') && lower.includes('runtime')) return 1;
            return 2;
        };
        return [...files].sort((a, b) => rank(a.name) - rank(b.name));
    }

    classifyTakeoutFile(fileName) {
        if (typeof fileName !== 'string' || !fileName) return 'unknown';
        const normalized = fileName.replace(/\\/g, '/');
        const segments = normalized.split('/');
        const basename = (segments[segments.length - 1] || '').toLowerCase();
        const lowerPath = normalized.toLowerCase();

        if (basename.endsWith('hvacruntime.jsonl')) return 'hvac';
        if (lowerPath.endsWith('homeaway_history/structuremode.jsonl') || basename === 'structuremode.jsonl') {
            return 'presence';
        }
        if (basename === 'targettemperaturesettingstrait.jsonl') return 'trait:targetTemperatureSettings';
        if (basename === 'setpointschedulesettingstrait.jsonl') return 'trait:setPointScheduleSettings';
        if (basename === 'structuremodetrait.jsonl') return 'trait:structureMode';
        if (basename === 'ecomodestatetrait.jsonl') return 'trait:ecoModeState';
        return 'unknown';
    }

    getUploadFileLabel(file) {
        return file?.webkitRelativePath || file?.name || '';
    }

    buildUnsupportedFileWarnings(files) {
        if (!files.length) return [];
        const preview = files.slice(0, 4).map(file => file.name).join(', ');
        const more = files.length > 4 ? ` (+${files.length - 4} more)` : '';
        return [`Ignored unsupported files: ${preview}${more}`];
    }

    mergeWithExistingData(incomingData) {
        return this.dedupeHvacRecords([...this.data, ...(incomingData || [])], { preferIncoming: true });
    }

    /**
     * Dedupe HVAC records by `getRecordDedupeKey()` (interval_start, falling
     * back to timestamp), then sort ascending by timestamp. Used by both merge
     * and replace paths so charts, persistence, and restore all agree on one
     * record per interval. With `options.preferIncoming` true, later records
     * overwrite earlier ones for the same key; by default the first-seen
     * record wins (replace-mode behavior).
     */
    dedupeHvacRecords(records, options = {}) {
        const preferIncoming = Boolean(options && options.preferIncoming);
        const deduped = new Map();
        (records || []).forEach((record) => {
            const key = this.getRecordDedupeKey(record);
            if (!deduped.has(key) || preferIncoming) {
                deduped.set(key, record);
            }
        });
        return this.sortDataByTimestamp(Array.from(deduped.values()));
    }

    getRecordDedupeKey(record) {
        const source = record?.interval_start || record?.timestamp;
        const date = new Date(source);
        if (Number.isNaN(date.getTime())) {
            return JSON.stringify(record);
        }
        return date.toISOString();
    }

    sortDataByTimestamp(records) {
        return [...records].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    }

    getPresenceUtils() {
        return typeof PresenceUtils !== 'undefined' ? PresenceUtils : (globalThis && globalThis.PresenceUtils) || null;
    }

    // Resolve the presence state for a (prepared) data point: prefer the
    // point's own presenceState; otherwise derive it via PresenceUtils from
    // the away counters (manual-away > auto-away > home), falling back to the
    // raw auto_away_time/manual_away_time fields. Null-safe for stub data;
    // never throws.
    getPresenceStateForPoint(point) {
        if (!point || typeof point !== 'object') return 'home';
        if (typeof point.presenceState === 'string' && point.presenceState) {
            return point.presenceState;
        }
        const manual = (typeof point.manualAwayTime === 'number' && isFinite(point.manualAwayTime))
            ? point.manualAwayTime
            : ((typeof point.manual_away_time === 'number' && isFinite(point.manual_away_time))
                ? point.manual_away_time : 0);
        const auto = (typeof point.autoAwayTime === 'number' && isFinite(point.autoAwayTime))
            ? point.autoAwayTime
            : ((typeof point.auto_away_time === 'number' && isFinite(point.auto_away_time))
                ? point.auto_away_time : 0);
        const utils = this.getPresenceUtils();
        if (utils && typeof utils.presenceStateFromRecord === 'function') {
            try {
                return utils.presenceStateFromRecord({ manual_away_time: manual, auto_away_time: auto });
            } catch (err) {
                // Fall through to the inline precedence below.
            }
        }
        if (manual !== 0) return 'manual-away';
        if (auto !== 0) return 'auto-away';
        return 'home';
    }

    // Append a "Presence: <state>" line to a chart's tooltip callbacks. The
    // state comes from the hovered point's presenceState (carried on the
    // dataset point objects); null-safe for stub charts and stub data.
    addPresenceTooltipCallback(chart) {
        try {
            if (!chart || !chart.options) return;
            const plugins = chart.options.plugins;
            if (!plugins || !plugins.tooltip) return;
            const callbacks = plugins.tooltip.callbacks || (plugins.tooltip.callbacks = {});
            const existing = callbacks.afterBody;
            callbacks.afterBody = (tooltipItems, options) => {
                let lines = [];
                if (typeof existing === 'function') {
                    const produced = existing(tooltipItems, options);
                    if (Array.isArray(produced)) lines = lines.concat(produced);
                    else if (produced !== null && produced !== undefined) lines.push(produced);
                }
                const item = Array.isArray(tooltipItems) ? tooltipItems[0] : tooltipItems;
                const raw = item && item.raw;
                let state = 'home';
                if (raw && typeof raw === 'object' && typeof raw.presenceState === 'string' && raw.presenceState) {
                    state = raw.presenceState;
                }
                lines.push(`Presence: ${state}`);
                return lines;
            };
        } catch (err) {
            // Never let a tooltip tweak break chart construction.
        }
    }

    buildPreparedPoint(d) {
        const utils = this.getPresenceUtils();
        let presenceState = 'home';
        if (utils && typeof utils.presenceStateFromRecord === 'function') {
            presenceState = utils.presenceStateFromRecord(d);
        } else {
            const manual = d.manual_away_time;
            const auto = d.auto_away_time;
            if (typeof manual === 'number' && isFinite(manual) && manual !== 0) {
                presenceState = 'manual-away';
            } else if (typeof auto === 'number' && isFinite(auto) && auto !== 0) {
                presenceState = 'auto-away';
            }
        }
        const optionalTemp = (value) => (value === null || value === undefined) ? null : this.getTemperatureForDisplay(value);
        return {
            x: d.timestamp,
            // Preserve the raw record's own interval so prepared points keep
            // interval / interval_minutes / interval_end-derived coverage.
            ownIntervalMs: this.getRecordOwnIntervalMs(d, this.presenceToMs(d.timestamp !== undefined ? d.timestamp : d.interval_start)),
            // Unit the temperature fields below were converted to, so
            // consumers can verify a cached point matches the active unit.
            tempUnit: this.temperatureUnit,
            indoorTemp: this.getTemperatureForDisplay(d.indoor_temp),
            outdoorTemp: this.getTemperatureForDisplay(d.outdoor_temp),
            coolingTarget: this.getTemperatureForDisplay(d.cooling_target),
            heatingTarget: this.getTemperatureForDisplay(d.heating_target),
            indoorHumidity: d.indoor_humidity,
            outdoorHumidity: d.outdoor_humidity,
            coolingTime: d.cooling_time / 60,
            heatingTime: d.heating_time / 60,
            autoAwayTime: (typeof d.auto_away_time === 'number' && isFinite(d.auto_away_time)) ? d.auto_away_time : 0,
            manualAwayTime: (typeof d.manual_away_time === 'number' && isFinite(d.manual_away_time)) ? d.manual_away_time : 0,
            presenceState: presenceState,
            schedHeatingTarget: optionalTemp(d.sched_heating_target),
            schedCoolingTarget: optionalTemp(d.sched_cooling_target),
            awayHeatingTemp: optionalTemp(d.away_heating_temp),
            awayCoolingTemp: optionalTemp(d.away_cooling_temp)
        };
    }

    // Canonical range filter for the derived chart extras. Returns a bundle
    // { setpointEvents, presenceSpans, presenceEvents, currentTraits } that is
    // consistent with the visible point window [startMs, endMs]:
    //  - setpointEvents: kept when their timestamp falls inside the range
    //    (numeric timestamp preferred, else Date.parse(timestamp));
    //  - presenceSpans: kept when they overlap the range and clipped to it so
    //    shading never extends past the visible window;
    //  - presenceEvents: kept when timestampMs (fallback Date.parse(timestamp))
    //    falls inside the range;
    //  - currentTraits: passed through unchanged.
    // Missing/NaN bounds are treated as open (no filtering), and a missing
    // this.chartExtras degrades safely to empty arrays.
    filterDerivedExtras(startMs, endMs) {
        const extras = this.chartExtras || {};
        const setpointEvents = Array.isArray(extras.setpointEvents) ? extras.setpointEvents : [];
        const presenceSpans = Array.isArray(extras.presenceSpans) ? extras.presenceSpans : [];
        const presenceEvents = Array.isArray(extras.presenceEvents) ? extras.presenceEvents : [];
        const currentTraits = (extras.currentTraits && typeof extras.currentTraits === 'object')
            ? extras.currentTraits
            : {};

        const hasStart = typeof startMs === 'number' && isFinite(startMs);
        const hasEnd = typeof endMs === 'number' && isFinite(endMs);

        // Open/unbounded range: pass everything through (spans unclipped).
        // Each array is returned as a fresh copy via slice(), so the derived
        // view never aliases the installed chartExtras arrays (consumers may
        // mutate it without touching the full bundle). currentTraits is
        // passed through by reference by design (identity-preserved).
        if (!hasStart && !hasEnd) {
            return {
                setpointEvents: setpointEvents.slice(),
                presenceSpans: presenceSpans.slice(),
                presenceEvents: presenceEvents.slice(),
                currentTraits: currentTraits
            };
        }

        const toEventMs = (event) => {
            if (!event || typeof event !== 'object') return null;
            if (typeof event.timestampMs === 'number' && isFinite(event.timestampMs)) {
                return event.timestampMs;
            }
            if (typeof event.timestamp === 'number' && isFinite(event.timestamp)) {
                return event.timestamp;
            }
            if (typeof event.timestamp === 'string' && event.timestamp) {
                const parsed = Date.parse(event.timestamp);
                return isNaN(parsed) ? null : parsed;
            }
            return null;
        };

        const inRange = (ms) => {
            if (ms === null) return false;
            if (hasStart && ms < startMs) return false;
            if (hasEnd && ms > endMs) return false;
            return true;
        };

        const filteredSetpoints = setpointEvents.filter(event => inRange(toEventMs(event)));

        const clippedSpans = [];
        for (const span of presenceSpans) {
            if (!span || typeof span !== 'object') continue;
            const spanStart = typeof span.startMs === 'number' && isFinite(span.startMs) ? span.startMs : null;
            const spanEnd = typeof span.endMs === 'number' && isFinite(span.endMs) ? span.endMs : null;
            if (spanStart === null || spanEnd === null) continue;
            // Overlap test: span.endMs > startMs && span.startMs < endMs.
            if (hasStart && spanEnd <= startMs) continue;
            if (hasEnd && spanStart >= endMs) continue;
            const clippedStart = hasStart ? Math.max(spanStart, startMs) : spanStart;
            const clippedEnd = hasEnd ? Math.min(spanEnd, endMs) : spanEnd;
            clippedSpans.push(Object.assign({}, span, {
                startMs: clippedStart,
                endMs: clippedEnd,
                start: new Date(clippedStart).toISOString(),
                end: new Date(clippedEnd).toISOString()
            }));
        }

        const filteredPresenceEvents = presenceEvents.filter(event => inRange(toEventMs(event)));

        return {
            setpointEvents: filteredSetpoints,
            presenceSpans: clippedSpans,
            presenceEvents: filteredPresenceEvents,
            currentTraits: currentTraits
        };
    }

    // Installs a freshly built full extras bundle as the initial consumer
    // view. The bundle is kept verbatim on this.chartExtras (arrays are never
    // mutated or filtered here, so echoed presenceEvents keep their identity
    // with this.presenceEvents), the active date range is cleared, and
    // filteredChartExtras is derived from the HVAC record window so the very
    // first render never exposes events outside the record window. Safe when
    // this.data is empty/invalid: getRecordWindowMs() returns null bounds and
    // filterDerivedExtras() then passes everything through as fresh copies.
    installInitialChartExtras(extras) {
        this.chartExtras = extras;
        this.activeDateRange = null;
        const { startMs, endMs } = this.getRecordWindowMs(this.data);
        this.filteredChartExtras = this.filterDerivedExtras(startMs, endMs);
        this.derivedExtrasFiltered = true;
    }

    // Consumers of the derived arrays should read this getter: the filtered
    // bundle while a date range is active, the full bundle otherwise.
    get activeChartExtras() {
        if (this.activeDateRange || this.derivedExtrasFiltered) {
            return this.filteredChartExtras || this.chartExtras || {
                setpointEvents: [], presenceSpans: [], presenceEvents: [], currentTraits: {}
            };
        }
        return this.chartExtras || {
            setpointEvents: [], presenceSpans: [], presenceEvents: [], currentTraits: {}
        };
    }

    // Window spanned by the available HVAC records: first/last record
    // timestamps as epoch ms. Accepts Date, number or ISO string timestamps.
    // Returns { startMs: null, endMs: null } for empty/invalid input and
    // never throws.
    getRecordWindowMs(records = this.data) {
        const empty = { startMs: null, endMs: null };
        if (!Array.isArray(records) || records.length === 0) {
            return empty;
        }
        const toMs = (ts) => {
            if (ts instanceof Date) {
                const ms = ts.getTime();
                return isFinite(ms) ? ms : null;
            }
            if (typeof ts === 'number' && isFinite(ts)) return ts;
            if (typeof ts === 'string' && ts) {
                const parsed = Date.parse(ts);
                return isNaN(parsed) ? null : parsed;
            }
            return null;
        };
        let startMs = null;
        let endMs = null;
        for (const record of records) {
            if (!record || typeof record !== 'object') continue;
            const ms = toMs(record.timestamp);
            if (ms === null) continue;
            if (startMs === null || ms < startMs) startMs = ms;
            if (endMs === null || ms > endMs) endMs = ms;
        }
        return { startMs, endMs };
    }

    buildChartExtras(records = this.data) {
        let setpointEvents = [];
        let presenceSpans = [];
        try {
            const utils = this.getPresenceUtils();
            if (utils && typeof utils.deriveSetpointEvents === 'function') {
                const derived = utils.deriveSetpointEvents(records);
                if (Array.isArray(derived)) {
                    setpointEvents = derived;
                }
            }
            if (utils && typeof utils.buildPresenceSpans === 'function') {
                const spans = utils.buildPresenceSpans(records);
                if (Array.isArray(spans)) {
                    presenceSpans = spans;
                }
            }
        } catch (error) {
            setpointEvents = [];
            presenceSpans = [];
        }
        if (setpointEvents.length === 0 && Array.isArray(this.setpointEvents)) {
            setpointEvents = this.setpointEvents;
        }
        return {
            setpointEvents: setpointEvents,
            presenceSpans: presenceSpans,
            presenceEvents: this.presenceEvents || [],
            currentTraits: this.currentTraits || {}
        };
    }

    get setpointEvents() {
        if (this._setpointEventsSource === this.data && Array.isArray(this._setpointEventsCache)) {
            return this._setpointEventsCache;
        }
        let events = [];
        try {
            const utils = globalThis.PresenceUtils;
            if (utils && typeof utils.deriveSetpointEvents === 'function') {
                const derived = utils.deriveSetpointEvents(this.data);
                if (Array.isArray(derived)) {
                    events = derived;
                }
            }
        } catch (error) {
            events = [];
        }
        this._setpointEventsCache = events;
        this._setpointEventsSource = this.data;
        return events;
    }

    invalidateSetpointEvents() {
        this._setpointEventsCache = null;
        this._setpointEventsSource = null;
    }

    applyPendingTakeoutMetadata() {
        const utils = globalThis.PresenceUtils;
        const mergeIntoExisting = Boolean(this.mergeOnNextParse) && !this.restoringFromStorage;
        const pendingPresence = Array.isArray(this.pendingPresenceEvents) ? this.pendingPresenceEvents : [];
        const pendingTraits = this.pendingTraits && typeof this.pendingTraits === 'object' ? this.pendingTraits : {};

        if (utils && typeof utils.mergePresenceEvents === 'function') {
            this.presenceEvents = utils.mergePresenceEvents(mergeIntoExisting ? this.presenceEvents : [], pendingPresence);
        } else {
            this.presenceEvents = mergeIntoExisting ? this.presenceEvents.concat(pendingPresence) : pendingPresence.slice();
        }

        const baseTraits = mergeIntoExisting ? this.currentTraits : {};
        const nextTraits = Object.assign({}, baseTraits);
        Object.keys(pendingTraits).forEach(key => {
            const value = pendingTraits[key];
            if (value !== null && value !== undefined) {
                nextTraits[key] = value;
            }
        });
        this.currentTraits = nextTraits;

        this.pendingPresenceEvents = [];
        this.pendingTraits = {};
        this.invalidateSetpointEvents();
    }

    /**
     * Apply the staged metadata (`pendingPresenceEvents` / `pendingTraits`) as a
     * patch onto the existing session instead of replacing it. Presence events are
     * merged (or appended) with whatever is already loaded, and only pending trait
     * keys with a non-null value overwrite the current snapshot, so unrelated
     * presence history and trait snapshots survive a metadata-only upload.
     */
    applyTakeoutMetadataPatch() {
        try {
            const utils = globalThis.PresenceUtils;
            const pendingPresence = Array.isArray(this.pendingPresenceEvents) ? this.pendingPresenceEvents : [];
            const pendingTraits = this.pendingTraits && typeof this.pendingTraits === 'object' ? this.pendingTraits : {};
            const existingPresence = Array.isArray(this.presenceEvents) ? this.presenceEvents : [];

            if (utils && typeof utils.mergePresenceEvents === 'function') {
                this.presenceEvents = utils.mergePresenceEvents(existingPresence, pendingPresence);
            } else {
                this.presenceEvents = existingPresence.concat(pendingPresence);
            }

            const nextTraits = Object.assign({}, this.currentTraits && typeof this.currentTraits === 'object' ? this.currentTraits : {});
            Object.keys(pendingTraits).forEach(key => {
                const value = pendingTraits[key];
                if (value !== null && value !== undefined) {
                    nextTraits[key] = value;
                }
            });
            this.currentTraits = nextTraits;

            this.pendingPresenceEvents = [];
            this.pendingTraits = {};
            this.invalidateSetpointEvents();
        } catch (err) {
            this.pendingPresenceEvents = [];
            this.pendingTraits = {};
        }
    }

    /**
     * Finish a metadata-only upload (no HVAC runtime records in the payload).
     *
     * Applies the freshly parsed presence/trait metadata through
     * `applyPendingTakeoutMetadata()` without replacing `this.data` or
     * `this.filteredData`, refreshes the UI/persistence when HVAC records are
     * already loaded, and always clears the processing state.
     */
    async applyMetadataOnlyUpload() {
        this.applyTakeoutMetadataPatch();

        if (this.data.length > 0) {
            this.parseStats = null;
            this.hideValidationWarning();
            this.updateAIDataPreview();
            this.updateAIActionState();
            this.updateDownloadButton();
        }

        await this.persistCurrentData();

        this.mergeOnNextParse = false;
        this.showLoading(false);
        this.isProcessing = false;

        if (this.uploadWarnings.length > 0) {
            this.showUploadNotice(this.uploadWarnings.join(' '));
        } else {
            this.hideUploadNotice();
        }
        this.uploadWarnings = [];
    }

    /**
     * Dispatch the chart pipeline for the current `this.data`.
     *
     * Uses the worker when available, otherwise runs the in-page fallback chain
     * so a workerless session still ends with `isProcessing`/`restoringFromStorage`
     * cleared instead of leaving every later upload ignored by the guard.
     */
    startChartPipeline() {
        if (this.data.length === 0) {
            return;
        }

        if (this.dataWorker) {
            this.prepareChartData();
        } else {
            this.prepareChartDataFallback();
        }
    }

    prepareChartData() {
        if (!this.dataWorker) {
            // Never silently no-op: run the in-page pipeline instead.
            this.prepareChartDataFallback();
            return;
        }

        if (this.data.length > 0) {
            this.dataWorker.postMessage({
                type: 'prepareChartData',
                data: {
                    rawData: this.data,
                    temperatureUnit: this.temperatureUnit,
                    presenceEvents: this.presenceEvents || [],
                    currentTraits: this.currentTraits || {}
                }
            });
        }
    }

    prepareChartDataFallback() {
        if (this.data.length === 0) {
            throw new Error('No valid data found in the file');
        }

        this.updateProgressStep('processing');
        this.filteredData = [...this.data];
        // A stale pending range from a unit-toggle rebuild must never leak
        // into a fallback run.
        this.pendingRangeRestore = null;
        // Install the initial derived extras view up front (record-window
        // derived, full bundle kept verbatim) so no stale state survives and
        // the first render never exposes out-of-window events.
        this.installInitialChartExtras(this.buildChartExtras(this.data));
        this.persistCurrentData();

        // Prepare chart data synchronously (fallback)
        setTimeout(() => {
            this.timeSeriesData = this.data.map(d => this.buildPreparedPoint(d));
            this.installInitialChartExtras(this.buildChartExtras(this.data));
            
            this.updateProgressStep('stats');
            setTimeout(() => {
                this.setupDateFilter();
                this.updateStats();
                this.showValidationWarning(); // Show warning if there were skipped lines
                this.updateProgressStep('charts');
                
                setTimeout(() => {
                    this.showSections();
                    this.createChartsProgressively();
                }, 10);
            }, 10);
        }, 10);
    }

    readFile(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (e) => resolve(e.target.result);
            reader.onerror = () => reject(new Error('Failed to read file'));
            reader.readAsText(file);
        });
    }

    readFileAsArrayBuffer(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (e) => resolve(e.target.result);
            reader.onerror = () => reject(new Error('Failed to read file as binary data'));
            reader.readAsArrayBuffer(file);
        });
    }

    showValidationWarning() {
        if (!this.parseStats || (this.parseStats.invalidJsonLines === 0 && this.parseStats.missingFieldsLines === 0)) {
            this.hideValidationWarning();
            return;
        }

        const { invalidJsonLines, missingFieldsLines } = this.parseStats;
        const warningDiv = document.getElementById('validationWarning');
        const detailsDiv = document.getElementById('validationWarningDetails');
        
        if (!warningDiv || !detailsDiv) return;
        
        let details = [];
        if (invalidJsonLines > 0) {
            details.push(`${invalidJsonLines} line(s) with invalid JSON format`);
        }
        if (missingFieldsLines > 0) {
            details.push(`${missingFieldsLines} line(s) missing required fields`);
        }
        
        detailsDiv.innerHTML = `
            <p><strong>Skipped invalid records:</strong></p>
            <ul>
                ${details.map(d => `<li>${d}</li>`).join('')}
            </ul>
            <p style="font-size: 0.85rem; color: #555; margin-top: 8px;">
                These lines were excluded from the analysis. The remaining ${this.data.length.toLocaleString()} valid records are displayed below.
            </p>
        `;
        
        warningDiv.style.display = 'block';
    }

    hideValidationWarning() {
        const warningDiv = document.getElementById('validationWarning');
        if (warningDiv) {
            warningDiv.style.display = 'none';
        }
    }

    parseJSONL(text) {
        const lines = text.trim().split('\n');
        const data = [];
        let emptyLines = 0;
        let invalidJsonLines = 0;
        let missingFieldsLines = 0;

        for (let i = 0; i < lines.length; i++) {
            try {
                let line = lines[i].trim();
                if (!line) {
                    emptyLines++;
                    continue;
                }

                const fixed = line
                .replace(/^"(.*)"$/, '$1') // Remove outer quotes
                .replace(/""/g, '"');     // Replace double double-quotes with single

                
                const record = JSON.parse(fixed);
                
                // Validate required fields. outdoor_temp is optional weather
                // data (frequently null) and must not disqualify an otherwise
                // valid record, or its HVAC runtime would be silently dropped.
                if (record.interval_start && record.indoor_temp !== undefined && record.indoor_temp !== null) {
                    record.timestamp = new Date(record.interval_start);
                    data.push(record);
                } else {
                    missingFieldsLines++;
                }
            } catch (error) {
                invalidJsonLines++;
                console.warn(`Error parsing line ${i + 1}:`, error);
            }
        }

        // Store stats for warning display
        this.parseStats = {
            invalidJsonLines,
            missingFieldsLines,
            emptyLines
        };

        // Check if we got any valid data
        if (data.length === 0) {
            const errorParts = [];
            
            if (invalidJsonLines > 0) {
                errorParts.push(`${invalidJsonLines} line(s) with invalid JSON`);
            }
            if (missingFieldsLines > 0) {
                errorParts.push(`${missingFieldsLines} line(s) missing required fields`);
            }
            
            let errorMsg;
            if (emptyLines > 0 && invalidJsonLines === 0 && missingFieldsLines === 0) {
                errorMsg = 'The file is empty or contains only blank lines. Please make sure you selected the correct HVAC runtime data file from Google Takeout.';
            } else if (errorParts.length > 0) {
                errorMsg = `No valid HVAC runtime records found. Issues: ${errorParts.join(', ')}. The file should contain lines with fields: interval_start, indoor_temp, outdoor_temp, and other HVAC runtime data.`;
            } else {
                errorMsg = 'No valid data found in file. Make sure you uploaded a Nest HVAC runtime data file from Google Takeout.';
            }
            
            throw new Error(errorMsg);
        }

        // Sort by timestamp
        data.sort((a, b) => a.timestamp - b.timestamp);
        return data;
    }

    updateStats() {
        const dataToUse = this.filteredData.length > 0 ? this.filteredData : this.data;
        const totalRecords = dataToUse.length;
        const indoorTemps = dataToUse.map(d => d.indoor_temp).filter(t => t != null);
        const outdoorTemps = dataToUse.map(d => d.outdoor_temp).filter(t => t != null);
        
        const avgIndoorTemp = indoorTemps.reduce((a, b) => a + b, 0) / indoorTemps.length;
        const avgOutdoorTemp = outdoorTemps.reduce((a, b) => a + b, 0) / outdoorTemps.length;
        
        // Convert temperatures for display
        const displayIndoorTemp = this.getTemperatureForDisplay(avgIndoorTemp);
        const displayOutdoorTemp = this.getTemperatureForDisplay(avgOutdoorTemp);
        
        const firstDate = dataToUse[0]?.timestamp;
        const lastDate = dataToUse[dataToUse.length - 1]?.timestamp;
        
        document.getElementById('totalRecords').textContent = totalRecords.toLocaleString();
        document.getElementById('avgIndoorTemp').textContent = displayIndoorTemp.toFixed(1);
        document.getElementById('avgOutdoorTemp').textContent = displayOutdoorTemp.toFixed(1);
        
        if (firstDate && lastDate) {
            const dateRange = `${firstDate.toLocaleDateString()} - ${lastDate.toLocaleDateString()}`;
            document.getElementById('dateRange').textContent = dateRange;
        }
        
        // Presence metrics + away setpoints (null-safe DOM writes; the
        // snapshot is always exposed on this.presenceStats for tests).
        this["renderPresenceStats"](dataToUse);
        
        // Update temperature unit labels
        this.updateTemperatureUnits();
    }

    // Compute presence metrics from raw records via the shared coverage
    // model: normalizePresenceRecords() + computePresenceCoverage(). Data
    // gaps are never credited, away counters are capped at observed
    // coverage, and away episodes break at gaps and home segments. Every
    // division is guarded against zero records / zero duration; never
    // returns NaN/Infinity.
    // ---- Shared presence coverage model ----
    // Canonical helpers used anywhere presence coverage is computed. All
    // methods are null-safe (non-array input, null entries) and never touch
    // the DOM.

    // Parse a timestamp-ish value into epoch ms, or null when unparseable.
    presenceToMs(value) {
        if (value instanceof Date) {
            const t = value.getTime();
            return isNaN(t) ? null : t;
        }
        if (typeof value === 'number') return isFinite(value) ? value : null;
        if (typeof value === 'string' && value) {
            const parsed = Date.parse(value);
            return isNaN(parsed) ? null : parsed;
        }
        return null;
    }

    // Own interval (ms) for a raw record or point: rec.interval when a
    // positive finite number; else rec.interval_minutes * 60000; else
    // interval_end - ms when both parse and the difference is > 0; else null.
    getRecordOwnIntervalMs(rec, ms) {
        const r = (rec && typeof rec === 'object') ? rec : {};
        if (typeof r.interval === 'number' && isFinite(r.interval) && r.interval > 0) {
            return r.interval;
        }
        if (typeof r.interval_minutes === 'number' && isFinite(r.interval_minutes) && r.interval_minutes > 0) {
            return r.interval_minutes * 60000;
        }
        // Every real Nest HvacRuntime row carries interval_end, so the
        // export itself owns the interval: interval_end - interval_start.
        const endMs = this.presenceToMs(r.interval_end);
        if (endMs !== null && ms !== null && ms !== undefined && isFinite(endMs - ms) && (endMs - ms) > 0) {
            return endMs - ms;
        }
        return null;
    }

    // Normalize raw Nest export records into the shared coverage shape:
    // { ms, ownIntervalMs, autoAwayMs, manualAwayMs, state }.
    // auto_away_time / manual_away_time are SECONDS in the export.
    normalizePresenceRecords(records) {
        const list = Array.isArray(records) ? records : [];
        const utils = this.getPresenceUtils();
        const stateOf = (rec) => {
            if (utils && typeof utils.presenceStateFromRecord === 'function') {
                try {
                    return utils.presenceStateFromRecord(rec);
                } catch (err) {
                    // Fall through to the inline precedence below.
                }
            }
            const manual = (typeof rec.manual_away_time === 'number' && isFinite(rec.manual_away_time)) ? rec.manual_away_time : 0;
            const auto = (typeof rec.auto_away_time === 'number' && isFinite(rec.auto_away_time)) ? rec.auto_away_time : 0;
            if (manual !== 0) return 'manual-away';
            if (auto !== 0) return 'auto-away';
            return 'home';
        };
        return list.map((rec) => {
            if (!rec || typeof rec !== 'object') {
                return { ms: null, ownIntervalMs: null, autoAwayMs: 0, manualAwayMs: 0, state: 'home' };
            }
            const ms = this.presenceToMs(rec.timestamp !== undefined ? rec.timestamp : rec.interval_start);
            const ownIntervalMs = this.getRecordOwnIntervalMs(rec, ms);
            const autoAwayMs = (typeof rec.auto_away_time === 'number' && isFinite(rec.auto_away_time) && rec.auto_away_time > 0)
                ? rec.auto_away_time * 1000 : 0;
            const manualAwayMs = (typeof rec.manual_away_time === 'number' && isFinite(rec.manual_away_time) && rec.manual_away_time > 0)
                ? rec.manual_away_time * 1000 : 0;
            return { ms, ownIntervalMs, autoAwayMs, manualAwayMs, state: stateOf(rec) };
        });
    }

    // Normalize prepared chart points into the same shared coverage shape.
    // Prepared away counters (autoAwayTime / manualAwayTime) are SECONDS.
    normalizePresencePoints(points) {
        const list = Array.isArray(points) ? points : [];
        return list.map((p) => {
            if (!p || typeof p !== 'object') {
                return { ms: null, ownIntervalMs: null, autoAwayMs: 0, manualAwayMs: 0, state: 'home' };
            }
            const ms = this.presenceToMs(p.x);
            const autoAwayMs = (typeof p.autoAwayTime === 'number' && isFinite(p.autoAwayTime) && p.autoAwayTime > 0)
                ? p.autoAwayTime * 1000 : 0;
            const manualAwayMs = (typeof p.manualAwayTime === 'number' && isFinite(p.manualAwayTime) && p.manualAwayTime > 0)
                ? p.manualAwayTime * 1000 : 0;
            let state;
            if (typeof p.presenceState === 'string' && p.presenceState) {
                state = p.presenceState;
            } else if (manualAwayMs !== 0) {
                state = 'manual-away';
            } else if (autoAwayMs !== 0) {
                state = 'auto-away';
            } else {
                state = 'home';
            }
            // Preserve the prepared point's own interval when present; fall
            // back to interval / interval_minutes / interval_end - ms so the
            // point path never loses the export-owned interval.
            let ownIntervalMs = (typeof p.ownIntervalMs === 'number' && isFinite(p.ownIntervalMs) && p.ownIntervalMs > 0)
                ? p.ownIntervalMs : this.getRecordOwnIntervalMs(p, ms);
            return { ms, ownIntervalMs, autoAwayMs, manualAwayMs, state };
        });
    }

    // Active filter window as { startMs, endMs } (each a finite number or
    // null). Null-safe when activeDateRange is absent or partial.
    getPresenceCoverageWindow() {
        const range = this.activeDateRange;
        const startMs = (range && typeof range.startMs === 'number' && isFinite(range.startMs)) ? range.startMs : null;
        const endMs = (range && typeof range.endMs === 'number' && isFinite(range.endMs)) ? range.endMs : null;
        return { startMs, endMs };
    }

    // SINGLE canonical coverage build: chart buckets and stats both read these
    // identical window-clipped segments. Coverage is built from the FULL raw
    // series (this.data) BEFORE any date filtering; computePresenceCoverage()
    // applies the shared activeDateRange window clip so nothing beyond the
    // filter end and no unobserved gap is credited. Falls back to explicit
    // records, then prepared points, then the current timeSeriesData.
    getPresenceCoverageSegments(options) {
        const opts = (options && typeof options === 'object') ? options : {};
        const raw = Array.isArray(this.data) ? this.data : [];
        if (raw.length > 0) {
            return this.computePresenceCoverage(this.normalizePresenceRecords(raw));
        }
        if (Array.isArray(opts.records) && opts.records.length > 0) {
            return this.computePresenceCoverage(this.normalizePresenceRecords(opts.records));
        }
        const points = (Array.isArray(opts.points) && opts.points.length > 0)
            ? opts.points
            : (Array.isArray(this.timeSeriesData) ? this.timeSeriesData : []);
        if (points.length === 0) return [];
        return this.computePresenceCoverage(this.normalizePresencePoints(points));
    }

    // Compute per-item observed coverage for normalized presence items:
    // { ms, startMs, coverageMs, autoAwayMs, manualAwayMs, homeMs, state, gapAfter }.
    // One entry per input item, same length/order. Coverage is capped by the
    // gap to the next item, recorded away counters are capped at coverage,
    // and unattributed coverage becomes homeMs. Each covered span is then
    // intersected with the shared activeDateRange window so stats and chart
    // read the SAME window-clipped segments.
    computePresenceCoverage(items) {
        const list = Array.isArray(items) ? items : [];
        const normalized = list.map((item) => {
            if (!item || typeof item !== 'object') {
                return { ms: null, ownIntervalMs: null, autoAwayMs: 0, manualAwayMs: 0, state: 'home' };
            }
            return {
                ms: (typeof item.ms === 'number' && isFinite(item.ms)) ? item.ms : null,
                ownIntervalMs: (typeof item.ownIntervalMs === 'number' && isFinite(item.ownIntervalMs) && item.ownIntervalMs > 0)
                    ? item.ownIntervalMs : null,
                autoAwayMs: (typeof item.autoAwayMs === 'number' && isFinite(item.autoAwayMs) && item.autoAwayMs > 0)
                    ? item.autoAwayMs : 0,
                manualAwayMs: (typeof item.manualAwayMs === 'number' && isFinite(item.manualAwayMs) && item.manualAwayMs > 0)
                    ? item.manualAwayMs : 0,
                state: (typeof item.state === 'string' && item.state) ? item.state : 'home'
            };
        });
        if (normalized.length === 0) return [];
        const win = this.getPresenceCoverageWindow();

        // Canonical interval: first positive ownIntervalMs, else the smallest
        // positive finite gap between consecutive non-null ms values, else 0.
        let canonicalIntervalMs = 0;
        for (let i = 0; i < normalized.length; i++) {
            if (normalized[i].ownIntervalMs !== null) {
                canonicalIntervalMs = normalized[i].ownIntervalMs;
                break;
            }
        }
        if (canonicalIntervalMs === 0) {
            let smallest = Infinity;
            for (let i = 0; i < normalized.length - 1; i++) {
                const a = normalized[i].ms;
                const b = normalized[i + 1].ms;
                if (a !== null && b !== null && b > a) {
                    const gap = b - a;
                    if (gap > 0 && gap < smallest) smallest = gap;
                }
            }
            // An unobserved gap must never define the export cadence: a
            // two-record export separated by two days would otherwise credit
            // each record with a 48 h nominal interval. Clamp the gap-based
            // fallback to a bounded maximum (1 h) so unobserved time is never
            // treated as coverage. Records carrying ownIntervalMs are untouched.
            canonicalIntervalMs = isFinite(smallest)
                ? Math.min(smallest, PRESENCE_CADENCE_FALLBACK_CAP_MS)
                : 0;
        }

        return normalized.map((item, i) => {
            const nominal = item.ownIntervalMs !== null ? item.ownIntervalMs : canonicalIntervalMs;
            let gap = Infinity;
            if (i < normalized.length - 1) {
                const nextMs = normalized[i + 1].ms;
                if (item.ms !== null && nextMs !== null && nextMs > item.ms) {
                    gap = nextMs - item.ms;
                }
            }
            let coverageMs = isFinite(gap) ? Math.min(nominal, gap) : nominal;
            if (!isFinite(coverageMs) || coverageMs < 0) coverageMs = 0;

            // Away attribution: cap recorded counters at observed coverage;
            // derived-only records (state away but zero counters) get the
            // whole coverage for their state's away bucket.
            let auto = Math.min(item.autoAwayMs, coverageMs);
            let manual = Math.min(item.manualAwayMs, Math.max(0, coverageMs - auto));
            if (item.autoAwayMs === 0 && item.manualAwayMs === 0) {
                if (item.state === 'auto-away') {
                    auto = coverageMs;
                    manual = 0;
                } else if (item.state === 'manual-away') {
                    manual = coverageMs;
                    auto = 0;
                }
            }
            const homeMs = Math.max(0, coverageMs - auto - manual);

            // State: derived-only home stays 'home'; finite counters report
            // the counter precedence state.
            let state = item.state;
            if (item.autoAwayMs !== 0 || item.manualAwayMs !== 0) {
                if (item.manualAwayMs !== 0) state = 'manual-away';
                else if (item.autoAwayMs !== 0) state = 'auto-away';
            } else if (state !== 'home' && state !== 'auto-away' && state !== 'manual-away') {
                state = 'home';
            }

            // Shared coverage window: intersect the covered span
            // [ms, ms + coverageMs] with [winStart, winEnd] and scale the
            // away/home split proportionally. gapAfter stays derived from the
            // ORIGINAL (unclipped) gap vs nominal so a data gap still breaks
            // away episodes. Items with no finite ms keep zero coverage.
            let clippedStart = item.ms;
            let clippedEnd = item.ms !== null ? item.ms + coverageMs : null;
            if (clippedEnd !== null) {
                if (win.startMs !== null) clippedStart = Math.max(clippedStart, win.startMs);
                if (win.endMs !== null) clippedEnd = Math.min(clippedEnd, win.endMs);
            }
            const clippedMs = (clippedStart !== null && clippedEnd !== null)
                ? Math.max(0, clippedEnd - clippedStart) : 0;
            let clippedAuto = auto;
            let clippedManual = manual;
            let clippedHome = homeMs;
            if (coverageMs > 0 && clippedMs < coverageMs) {
                const ratio = clippedMs / coverageMs;
                clippedAuto = auto * ratio;
                clippedManual = manual * ratio;
                clippedHome = homeMs * ratio;
            }

            return {
                ms: item.ms,
                startMs: clippedStart,
                coverageMs: clippedMs,
                autoAwayMs: clippedAuto,
                manualAwayMs: clippedManual,
                homeMs: clippedHome,
                state,
                gapAfter: isFinite(gap) ? gap > nominal : false
            };
        });
    }

    computePresenceStats(records) {
        const stats = {
            percentHome: 0,
            autoAwayHours: 0,
            manualAwayHours: 0,
            awayEpisodes: 0,
            avgAwayDurationMs: 0,
            longestAwayDurationMs: 0
        };
        // Read the shared coverage build (full raw series when loaded) so
        // stats and chart buckets agree on observed coverage.
        const segments = this.getPresenceCoverageSegments({ records });
        if (segments.length === 0) return stats;

        let totalMs = 0;
        let homeMs = 0;
        let autoAwayMs = 0;
        let manualAwayMs = 0;
        let awayMs = 0;
        let episodes = 0;
        let longestAwayMs = 0;
        let inAwayRun = false;
        let currentAwayRunMs = 0;

        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            const coverageMs = (typeof seg.coverageMs === 'number' && isFinite(seg.coverageMs) && seg.coverageMs > 0)
                ? seg.coverageMs : 0;
            const segAuto = (typeof seg.autoAwayMs === 'number' && isFinite(seg.autoAwayMs) && seg.autoAwayMs > 0)
                ? seg.autoAwayMs : 0;
            const segManual = (typeof seg.manualAwayMs === 'number' && isFinite(seg.manualAwayMs) && seg.manualAwayMs > 0)
                ? seg.manualAwayMs : 0;
            const segHome = Math.max(0, coverageMs - segAuto - segManual);
            const segAwayMs = segAuto + segManual;

            totalMs += coverageMs;
            homeMs += segHome;
            autoAwayMs += segAuto;
            manualAwayMs += segManual;
            awayMs += segAwayMs;

            // A segment belongs to an away run only when it is non-home AND
            // carries recorded away time. A run is broken by a home segment,
            // a zero-coverage segment, or a data gap after the previous
            // segment (the previous segment keeps its own coverage, but the
            // next segment starts a fresh run).
            const away = seg.state !== 'home' && segAwayMs > 0;
            const prevGap = i > 0 && segments[i - 1].gapAfter === true;
            if (prevGap || coverageMs === 0 || !away) {
                inAwayRun = false;
                currentAwayRunMs = 0;
            }
            if (away) {
                if (!inAwayRun) {
                    episodes++;
                    inAwayRun = true;
                }
                // Each segment contributes only its own away duration, so a
                // partial-away interval never overstates the run.
                currentAwayRunMs += segAwayMs;
                if (currentAwayRunMs > longestAwayMs) longestAwayMs = currentAwayRunMs;
            }
        }

        stats.percentHome = totalMs > 0 ? (homeMs / totalMs) * 100 : 0;
        stats.autoAwayHours = autoAwayMs / 3600000;
        stats.manualAwayHours = manualAwayMs / 3600000;
        stats.awayEpisodes = episodes;
        stats.avgAwayDurationMs = episodes > 0 ? awayMs / episodes : 0;
        stats.longestAwayDurationMs = longestAwayMs;
        return stats;
    }

    // Latest structuremode presence change, read ONLY from the exact
    // structuremode log (the presenceEvents array of
    // this.getFilteredChartExtras(), falling back to this.presenceEvents).
    // Returns { structureMode, changeReason } or null when no events exist —
    // never inferred from HVAC records.
    getLatestPresenceChange() {
        let events = [];
        try {
            const extras = this.getFilteredChartExtras();
            if (extras && Array.isArray(extras.presenceEvents)) {
                events = extras.presenceEvents;
            } else if (Array.isArray(this.presenceEvents)) {
                events = this.presenceEvents;
            }
        } catch (err) {
            events = [];
        }
        if (!Array.isArray(events) || events.length === 0) return null;

        const eventMs = (ev) => {
            if (!ev || typeof ev !== 'object') return null;
            if (typeof ev.timestampMs === 'number' && isFinite(ev.timestampMs)) return ev.timestampMs;
            if (ev.timestamp !== undefined && ev.timestamp !== null) {
                const parsed = (ev.timestamp instanceof Date)
                    ? ev.timestamp.getTime()
                    : Date.parse(String(ev.timestamp));
                return isNaN(parsed) ? null : parsed;
            }
            return null;
        };

        let latest = null;
        let latestMs = null;
        for (let i = 0; i < events.length; i++) {
            const ev = events[i];
            if (!ev || typeof ev !== 'object') continue;
            const ms = eventMs(ev);
            if (ms === null) continue;
            if (latestMs === null || ms >= latestMs) {
                latestMs = ms;
                latest = ev;
            }
        }
        if (!latest) return null;
        return {
            structureMode: (latest.structureMode !== undefined && latest.structureMode !== null) ? latest.structureMode : null,
            changeReason: (latest.changeReason !== undefined && latest.changeReason !== null) ? latest.changeReason : null,
            timestampMs: latestMs
        };
    }

    // Away heating/cooling setpoints from the current records (falling back
    // to the latest in-window prepared point / filtered extras). The selected
    // raw records are the single raw source, converted exactly once with
    // getTemperatureForDisplay() into the active display unit. Every fallback
    // is range-restricted to the active coverage window AND unit-verified
    // (its stamped unit must equal this.temperatureUnit) before it is
    // accepted; a mismatched point is skipped entirely, never converted.
    // Returns { heatingTemp, coolingTemp } with null for missing sides.
    getAwaySetpointsForStats(records) {
        let heating = null;
        let cooling = null;
        // Per-side unit tracking: true while the collected value is still in
        // the raw record unit and needs a display conversion; false when it
        // came from an already display-converted source (prepared points or
        // the filtered extras bundle) and must not be converted again.
        let heatingIsRaw = false;
        let coolingIsRaw = false;
        const list = Array.isArray(records) ? records : [];
        const window = this.getPresenceCoverageWindow();
        const windowStart = (window && typeof window.startMs === 'number' && isFinite(window.startMs)) ? window.startMs : null;
        const windowEnd = (window && typeof window.endMs === 'number' && isFinite(window.endMs)) ? window.endMs : null;
        // True when a timestamp (Date / number / parseable string) lies inside
        // the active window; always true when the window has no bounds.
        const inWindow = (ts) => {
            if (windowStart === null && windowEnd === null) return true;
            let ms = null;
            if (ts instanceof Date) {
                ms = ts.getTime();
            } else if (typeof ts === 'number') {
                ms = ts;
            } else if (ts !== undefined && ts !== null) {
                const parsed = Date.parse(String(ts));
                if (!isNaN(parsed)) ms = parsed;
            }
            if (ms === null || !isFinite(ms)) return false;
            if (windowStart !== null && ms < windowStart) return false;
            if (windowEnd !== null && ms > windowEnd) return false;
            return true;
        };
        const recordInWindow = (rec) => inWindow(rec.timestamp !== undefined && rec.timestamp !== null ? rec.timestamp : rec.ms);

        // Preferred: the latest in-window record carrying either away
        // setpoint. Out-of-selection records can never supply a setpoint.
        // Raw values stay unconverted here and get exactly one conversion at
        // the end.
        for (let i = list.length - 1; i >= 0; i--) {
            const rec = list[i];
            if (!rec || typeof rec !== 'object') continue;
            if (!recordInWindow(rec)) continue;
            if (heating === null && typeof rec.away_heating_temp === 'number' && isFinite(rec.away_heating_temp)) {
                heating = rec.away_heating_temp;
                heatingIsRaw = true;
            }
            if (cooling === null && typeof rec.away_cooling_temp === 'number' && isFinite(rec.away_cooling_temp)) {
                cooling = rec.away_cooling_temp;
                coolingIsRaw = true;
            }
            if (heating !== null && cooling !== null) break;
        }

        // Fallback: the latest in-window prepared point whose stamped tempUnit
        // matches the active display unit (already display-converted; never
        // convert a mismatched point — skip it entirely).
        if ((heating === null || cooling === null) && Array.isArray(this.timeSeriesData) && this.timeSeriesData.length > 0) {
            for (let i = this.timeSeriesData.length - 1; i >= 0; i--) {
                const point = this.timeSeriesData[i];
                if (!point || typeof point !== 'object') continue;
                if (point.tempUnit !== this.temperatureUnit) continue;
                if (!inWindow(point.x)) continue;
                if (heating === null && typeof point.awayHeatingTemp === 'number' && isFinite(point.awayHeatingTemp)) {
                    heating = point.awayHeatingTemp;
                    heatingIsRaw = false;
                }
                if (cooling === null && typeof point.awayCoolingTemp === 'number' && isFinite(point.awayCoolingTemp)) {
                    cooling = point.awayCoolingTemp;
                    coolingIsRaw = false;
                }
                if (heating !== null && cooling !== null) break;
            }
        }

        // Fallback: the filtered extras bundle (if it carries setpoints).
        // Accept an entry only when its stamped unit (tempUnit or unit) equals
        // the active display unit; otherwise skip it — never convert it.
        if (heating === null || cooling === null) {
            try {
                const extras = this.getFilteredChartExtras();
                const source = extras && Array.isArray(extras.awaySetpoints) ? extras.awaySetpoints : null;
                if (source && source.length > 0) {
                    for (let i = source.length - 1; i >= 0; i--) {
                        const last = source[i];
                        if (!last || typeof last !== 'object') continue;
                        const stampedUnit = (last.tempUnit !== undefined && last.tempUnit !== null) ? last.tempUnit : last.unit;
                        if (stampedUnit !== this.temperatureUnit) continue;
                        if (heating === null && typeof last.awayHeatingTemp === 'number' && isFinite(last.awayHeatingTemp)) {
                            heating = last.awayHeatingTemp;
                            heatingIsRaw = false;
                        }
                        if (cooling === null && typeof last.awayCoolingTemp === 'number' && isFinite(last.awayCoolingTemp)) {
                            cooling = last.awayCoolingTemp;
                            coolingIsRaw = false;
                        }
                        if (heating !== null && cooling !== null) break;
                    }
                }
            } catch (err) {
                // Extras unavailable; leave as-is.
            }
        }

        // Convert only sides that came from the raw-record source; never
        // convert null or an already display-converted value.
        const toDisplay = (value) => this.getTemperatureForDisplay(value);
        return {
            heatingTemp: (heating !== null && heatingIsRaw) ? toDisplay(heating) : heating,
            coolingTemp: (cooling !== null && coolingIsRaw) ? toDisplay(cooling) : cooling
        };
    }

    // Null-safe DOM write helper: a missing element never throws.
    setPresenceStatText(id, text) {
        try {
            const el = document.getElementById(id);
            if (el) el.textContent = text;
        } catch (err) {
            // Stub documents without getElementById must not break stats.
        }
    }

    // Compute the presence snapshot, expose it on this.presenceStats and
    // render it into the presence stats elements. Never throws.
    renderPresenceStats(dataToUse) {
        const records = Array.isArray(dataToUse) ? dataToUse : [];
        const presence = this.computePresenceStats(records);
        const lastChange = this.getLatestPresenceChange();
        const awaySetpoints = this.getAwaySetpointsForStats(records);

        // Plain-object snapshot for tests (no DOM required).
        this.presenceStats = {
            percentHome: presence.percentHome,
            autoAwayHours: presence.autoAwayHours,
            manualAwayHours: presence.manualAwayHours,
            awayEpisodes: presence.awayEpisodes,
            avgAwayDurationMs: presence.avgAwayDurationMs,
            longestAwayDurationMs: presence.longestAwayDurationMs,
            lastChange: lastChange,
            awayHeatingTemp: awaySetpoints.heatingTemp,
            awayCoolingTemp: awaySetpoints.coolingTemp
        };

        const formatDuration = (ms) => {
            if (!isFinite(ms) || ms <= 0) return '0h 0m';
            const totalMinutes = Math.floor(ms / 60000);
            const hours = Math.floor(totalMinutes / 60);
            const minutes = totalMinutes % 60;
            return `${hours}h ${minutes}m`;
        };

        // Show the stats card whenever there is data to describe.
        try {
            const card = document.getElementById('presenceStatsCard');
            if (card) card.style.display = records.length > 0 ? '' : 'none';
        } catch (err) {
            // Ignore stub documents.
        }

        this.setPresenceStatText('presenceTimeHome', `${presence.percentHome.toFixed(1)}%`);
        this.setPresenceStatText('presenceAutoAwayHours', presence.autoAwayHours.toFixed(1));
        this.setPresenceStatText('presenceManualAwayHours', presence.manualAwayHours.toFixed(1));
        this.setPresenceStatText('presenceAwayEpisodes', String(presence.awayEpisodes));
        this.setPresenceStatText('presenceAvgAwayDuration', formatDuration(presence.avgAwayDurationMs));
        this.setPresenceStatText('presenceLongestAwayDuration', formatDuration(presence.longestAwayDurationMs));

        // Last presence change: only from the structuremode log; neutral
        // placeholder when no presenceEvents exist (never inferred).
        if (lastChange && lastChange.structureMode !== null) {
            const reason = lastChange.changeReason;
            let timeText = null;
            if (typeof lastChange.timestampMs === 'number' && isFinite(lastChange.timestampMs)) {
                try {
                    timeText = new Date(lastChange.timestampMs).toLocaleString();
                } catch (err) {
                    timeText = null;
                }
            }
            const stateText = reason ? `${lastChange.structureMode} (${reason})` : String(lastChange.structureMode);
            this.setPresenceStatText('presenceLastChange',
                timeText ? `${stateText} at ${timeText}` : stateText);
        } else {
            this.setPresenceStatText('presenceLastChange', '—');
        }

        // Away setpoints: shown when at least one side is present, hidden
        // (no error) when both are absent.
        const heating = awaySetpoints.heatingTemp;
        const cooling = awaySetpoints.coolingTemp;
        // Short unit symbol matching the active display unit (the long label
        // from getTemperatureUnitLabel() is for prose, not stat values).
        const unit = this.temperatureUnit === 'F' ? '°F' : '°C';
        try {
            const row = document.getElementById('presenceAwaySetpointsRow');
            if (heating === null && cooling === null) {
                this.setPresenceStatText('presenceAwaySetpoints', '');
                if (row) row.style.display = 'none';
            } else {
                const parts = [];
                if (heating !== null) parts.push(`Away heating ${heating.toFixed(1)}${unit}`);
                if (cooling !== null) parts.push(`Away cooling ${cooling.toFixed(1)}${unit}`);
                this.setPresenceStatText('presenceAwaySetpoints', parts.join(' / '));
                if (row) row.style.display = '';
            }
        } catch (err) {
            // Row missing in stub documents: nothing to hide, no error.
        }
    }

    createCharts() {
        this.destroyExistingCharts();
        
        // Use filtered data for charts
        const dataToUse = this.getFilteredTimeSeriesData();

        // Create all charts
        this.createTemperatureChart(dataToUse);
        this.createTargetChart(dataToUse);
        this.createHumidityChart(dataToUse);
        this.createRuntimeChart(dataToUse);
        this['createPresenceChart'](dataToUse);
        this.createCorrelationChart(dataToUse);

        // Deliver the derived extras bundle to shading/markers/table.
        this.deliverDerivedExtrasToConsumers();
    }

    createChartsProgressively() {
        this.destroyExistingCharts();
        const dataToUse = this.getFilteredTimeSeriesData();

        // Synchronous first delivery so consumers have a bundle immediately.
        this.deliverDerivedExtrasToConsumers();
        
        const charts = [
            { name: 'Temperature Chart', method: () => this.createTemperatureChart(dataToUse) },
            { name: 'Target Chart', method: () => this.createTargetChart(dataToUse) },
            { name: 'Humidity Chart', method: () => this.createHumidityChart(dataToUse) },
            { name: 'Runtime Chart', method: () => this.createRuntimeChart(dataToUse) },
            { name: 'Presence Chart', method: () => this['createPresenceChart'](dataToUse) },
            { name: 'Correlation Chart', method: () => this.createCorrelationChart(dataToUse) }
        ];
        
        let currentChart = 0;
        
        const createNextChart = () => {
            if (currentChart < charts.length) {
                const chart = charts[currentChart];
                this.updateProgressStep('charts', `Creating ${chart.name}... (${currentChart + 1}/${charts.length})`);
                
                // Use setTimeout to allow UI to update
                setTimeout(() => {
                    chart.method();
                    currentChart++;
                    createNextChart();
                }, 50);
            } else {
                // All charts created
                this.deliverDerivedExtrasToConsumers();
                this.updateProgressStep('complete');
                setTimeout(() => {
                    this.showLoading(false);
                    this.isProcessing = false;
                }, 500);
            }
        };
        
        createNextChart();
    }

    getFilteredTimeSeriesData() {
        const dataToUse = this.filteredData.length > 0 ? this.filteredData : this.data;
        // Cache reuse is validated against the source records, not length
        // alone: the cached series must cover every source record (matching
        // length AND matching first/last timestamps), otherwise regenerate.
        const toMs = (value) => (value instanceof Date ? value.getTime() : new Date(value).getTime());
        const cacheCoversSource = this.timeSeriesData.length > 0 && dataToUse.length > 0 &&
            this.timeSeriesData.length === dataToUse.length &&
            toMs(this.timeSeriesData[0]?.x) === toMs(dataToUse[0]?.timestamp) &&
            toMs(this.timeSeriesData[this.timeSeriesData.length - 1]?.x) === toMs(dataToUse[dataToUse.length - 1]?.timestamp);
        if (!cacheCoversSource) {
            // Regenerate time series data if needed
            return dataToUse.map(d => this.buildPreparedPoint(d));
        }
        
        // Filter existing time series data if we have time filtering.
        // When a range is active (date filter or chart zoom), use the active
        // range bounds so points, presence shading and setpoint markers all
        // describe the same window as the filtered derived bundle.
        let startTime = dataToUse[0]?.timestamp;
        let endTime = dataToUse[dataToUse.length - 1]?.timestamp;
        
        if (this.activeDateRange) {
            const rangeStart = this.activeDateRange.startMs;
            const rangeEnd = this.activeDateRange.endMs;
            if (typeof rangeStart === 'number' && isFinite(rangeStart)) {
                startTime = new Date(rangeStart);
            }
            if (typeof rangeEnd === 'number' && isFinite(rangeEnd)) {
                endTime = new Date(rangeEnd);
            }
        }
        
        if (!startTime || !endTime) return this.timeSeriesData;
        
        return this.timeSeriesData.filter(d => 
            d.x >= startTime && d.x <= endTime
        );
    }
    
    // Consumer-facing accessor for the derived chart extras: the filtered
    // bundle (presence spans, setpoint events, presence events, traits)
    // when a date range is active, the full unfiltered bundle otherwise.
    // Presence shading, setpoint markers and the event table should read
    // this instead of this.chartExtras directly.
    getFilteredChartExtras() {
        return this.activeChartExtras;
    }

    // Resolved minimum |delta| threshold for hiding tiny setpoint changes.
    // Uses this.minSetpointDelta when it is a finite number >= 0, otherwise
    // falls back to 0.5.
    getEffectiveMinSetpointDelta() {
        const value = this.minSetpointDelta;
        if (typeof value === 'number' && isFinite(value) && value >= 0) return value;
        return 0.5;
    }

    // Parses an event timestamp into epoch ms. Prefers numeric timestampMs,
    // then numeric timestamp, then Date.parse(timestamp); null when the event
    // is malformed or its timestamp is unparseable.
    getSetpointEventTimestampMs(event) {
        if (!event || typeof event !== 'object') return null;
        if (typeof event.timestampMs === 'number' && isFinite(event.timestampMs)) return event.timestampMs;
        if (typeof event.timestamp === 'number' && isFinite(event.timestamp)) return event.timestamp;
        if (typeof event.timestamp === 'string' && event.timestamp) {
            const parsed = Date.parse(event.timestamp);
            return isNaN(parsed) ? null : parsed;
        }
        return null;
    }

    // Read-only visibility filter over setpoint events. Never mutates the
    // source array and never re-derives events from raw records: it derives a
    // NEW array from the passed events (or getFilteredChartExtras().setpointEvents).
    // Rules:
    //  - drops 'mode' events and events with null from/to or an unparseable
    //    timestamp;
    //  - drops 'gradual' events when this.hideGradualAdjustments is truthy;
    //  - drops events whose delta is a finite number with
    //    Math.abs(delta) < getEffectiveMinSetpointDelta() (events with
    //    null/non-finite delta are kept unless dropped by the earlier rules);
    //  - returns survivors sorted by timestamp ascending.
    getVisibleSetpointEvents(events) {
        let source = events;
        if (!Array.isArray(source)) {
            const extras = this.getFilteredChartExtras();
            source = (extras && Array.isArray(extras.setpointEvents)) ? extras.setpointEvents : [];
        }

        const minDelta = this.getEffectiveMinSetpointDelta();
        const hideGradual = !!this.hideGradualAdjustments;

        const visible = [];
        source.forEach((event) => {
            if (!event || typeof event !== 'object') return;
            if (event.source === 'mode') return;
            if (event.from === null || event.from === undefined) return;
            if (event.to === null || event.to === undefined) return;
            const tsMs = this.getSetpointEventTimestampMs(event);
            if (tsMs === null) return;
            if (hideGradual && event.source === 'gradual') return;
            const delta = event.delta;
            if (typeof delta === 'number' && isFinite(delta) && Math.abs(delta) < minDelta) return;
            visible.push(event);
        });

        visible.sort((a, b) => {
            const aMs = this.getSetpointEventTimestampMs(a);
            const bMs = this.getSetpointEventTimestampMs(b);
            const aVal = aMs === null ? Infinity : aMs;
            const bVal = bMs === null ? Infinity : bMs;
            return aVal - bVal;
        });

        return visible;
    }

    // Distinct marker colors per setpoint event source. Unknown/missing
    // sources fall back to a neutral gray-blue.
    getSetpointSourceColor(source) {
        const colors = {
            scheduled: 'rgba(52, 152, 219, 0.9)',
            manual: 'rgba(46, 204, 113, 0.9)',
            away: 'rgba(155, 89, 182, 0.9)',
            gradual: 'rgba(243, 156, 18, 0.9)'
        };
        return colors[source] || 'rgba(149, 165, 166, 0.9)';
    }

    // Chart.js plugins that render the derived extras bundle (presence
    // shading + setpoint markers). Built fresh from getFilteredChartExtras()
    // so every chart construction and every re-delivery picks up the current
    // filtered bundle. Defensive: stub charts in tests never throw.
    getDerivedExtrasPlugins() {
        const viewer = this;

        const setpointMarkers = {
            id: 'setpointMarkers',
            afterDatasetsDraw: (chart) => {
                try {
                    if (!chart || !chart.ctx || !chart.chartArea || !chart.scales || !chart.scales.x) return;

                    // Reset hitboxes at the start of every pass so stale
                    // markers never survive a redraw.
                    chart.$setpointMarkers = [];

                    const ctx = chart.ctx;
                    const area = chart.chartArea;
                    const xScale = chart.scales.x;
                    const viewMin = xScale.min;
                    const viewMax = xScale.max;

                    // Single authoritative visibility filter: both the tick
                    // pass and the colored-dot pass draw from this array only,
                    // so no event excluded by the filter (mode events, null
                    // endpoints, hidden gradual, |delta| < minDelta) can ever
                    // produce a stroke/lineTo/arc/fill.
                    const events = viewer.getVisibleSetpointEvents();

                    // Pass 1: one tick stroke per visible in-range event.
                    ctx.save();
                    ctx.strokeStyle = 'rgba(46, 204, 113, 0.85)';
                    ctx.lineWidth = 2;
                    events.forEach((event) => {
                        if (!event || typeof event !== 'object') return;
                        // Defensive: never paint mode events or null endpoints
                        // even if a hand-built list slips through.
                        if (event.source === 'mode') return;
                        if (event.from === null || event.from === undefined) return;
                        if (event.to === null || event.to === undefined) return;

                        const tsMs = viewer.getSetpointEventTimestampMs(event);
                        if (tsMs === null) return;
                        if (typeof viewMin === 'number' && tsMs < viewMin) return;
                        if (typeof viewMax === 'number' && tsMs > viewMax) return;

                        const px = xScale.getPixelForValue(tsMs);
                        if (!isFinite(px)) return;
                        const x = Math.max(area.left, Math.min(area.right, px));
                        ctx.beginPath();
                        ctx.moveTo(x, area.bottom);
                        ctx.lineTo(x, area.bottom - 8);
                        ctx.stroke();
                    });
                    ctx.restore();

                    // Pass 2: source-colored dots + hitboxes for the same
                    // visible events. arc/fill are feature-detected so
                    // recording/stub contexts without them never throw.
                    ctx.save();

                    events.forEach((event) => {
                        if (!event || typeof event !== 'object') return;
                        // Never draw anything for null from/to or mode events
                        // (getVisibleSetpointEvents already filters these, but
                        // stay defensive for hand-built event lists).
                        if (event.source === 'mode') return;
                        if (event.from === null || event.from === undefined) return;
                        if (event.to === null || event.to === undefined) return;

                        const tsMs = viewer.getSetpointEventTimestampMs(event);
                        if (tsMs === null) return;
                        if (typeof viewMin === 'number' && tsMs < viewMin) return;
                        if (typeof viewMax === 'number' && tsMs > viewMax) return;

                        const px = xScale.getPixelForValue(tsMs);
                        if (!isFinite(px)) return;
                        const x = Math.max(area.left, Math.min(area.right, px));
                        const y = area.top + 10;
                        const radius = 4;

                        if (typeof ctx.arc === 'function') {
                            ctx.beginPath();
                            ctx.arc(x, y, radius, 0, Math.PI * 2);
                            ctx.fillStyle = viewer.getSetpointSourceColor(event.source);
                            if (typeof ctx.fill === 'function') ctx.fill();
                            ctx.lineWidth = 1;
                            ctx.strokeStyle = '#ffffff';
                            if (typeof ctx.stroke === 'function') ctx.stroke();
                        }

                        chart.$setpointMarkers.push({
                            x: x,
                            y: y,
                            radius: radius + 3,
                            event: event
                        });
                    });

                    ctx.restore();
                } catch (err) {
                    // Never let a rendering hiccup break the chart.
                }
            }
        };

        return [this.createPresenceBackgroundPlugin(), setpointMarkers];
    }

    // Renderer for the presence/setpoint event table. Always sets
    // this.renderedPresenceEventTable (never undefined) and only touches the
    // DOM when #presenceEventTableBody actually resolves to an element.
    renderPresenceEventTable(extras) {
        const events = (extras && Array.isArray(extras.presenceEvents)) ? extras.presenceEvents : [];
        this.renderedPresenceEventTable = events.map(ev => ({
            timestamp: ev ? ev.timestamp : undefined,
            timestampMs: ev ? ev.timestampMs : undefined,
            structureMode: ev ? ev.structureMode : undefined,
            changeReason: ev ? ev.changeReason : undefined
        }));

        try {
            if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') return;
            const tbody = document.getElementById('presenceEventTableBody');
            if (!tbody) return;

            // Clear previous rows. replaceChildren() (with no arguments) is
            // the DOM-standard clear and is what the headless test stub
            // supports; innerHTML stays as the fallback for exotic stubs.
            if (typeof tbody.replaceChildren === 'function') {
                tbody.replaceChildren();
            } else {
                tbody.innerHTML = '';
            }

            this.renderedPresenceEventTable.forEach((row) => {
                const tr = document.createElement('tr');
                const timeCell = document.createElement('td');
                const stateCell = document.createElement('td');

                let timeText = '';
                if (typeof row.timestampMs === 'number' && isFinite(row.timestampMs)) {
                    timeText = new Date(row.timestampMs).toLocaleString();
                } else if (row.timestamp) {
                    timeText = String(row.timestamp);
                }
                timeCell.textContent = timeText;

                let stateText = '';
                if (row.structureMode) stateText += String(row.structureMode);
                if (row.changeReason) {
                    stateText += stateText ? ` — ${row.changeReason}` : String(row.changeReason);
                }
                stateCell.textContent = stateText;

                tr.appendChild(timeCell);
                tr.appendChild(stateCell);
                tbody.appendChild(tr);
            });
        } catch (err) {
            // DOM may be unavailable (tests) — the rendered array above is
            // still the testable contract.
        }

        this.syncPresenceEventSection(this.renderedPresenceEventTable.length > 0);
    }

    // Localized time text for a setpoint event timestamp (epoch ms) in the
    // app's display time zone. Falls back to a plain toLocaleString when the
    // zone is unavailable, and finally to an empty string for bad input.
    formatSetpointEventTime(ms) {
        if (typeof ms !== 'number' || !isFinite(ms)) return '';
        const timeZone = this.getDisplayTimeZone();
        if (timeZone) {
            try {
                return new Date(ms).toLocaleString(undefined, {
                    timeZone,
                    dateStyle: 'medium',
                    timeStyle: 'short'
                });
            } catch (err) {
                // Unknown/invalid zone — fall through to the plain format.
            }
        }
        try {
            return new Date(ms).toLocaleString();
        } catch (err) {
            return '';
        }
    }

    // Actor info for the setpoint-event table. Reads the trait snapshot from
    // getFilteredChartExtras().currentTraits (never mutates it): scans the
    // targetTemperatureSettings payload — the settings object itself, its
    // entries/values, objects nested inside arrays under object keys, and any
    // nested actor payload (currentActorInfo / actorInfo / currentActor) —
    // for actor method + action time. Flat `actorMethod` wins over `method`,
    // and among all candidates the one with the latest parseable action time
    // wins (a candidate without a parseable time never beats one that has a
    // time; when no candidate has a parseable time the first candidate with a
    // method wins). Returns { actorMethod, timeOfAction } (timeOfAction is the
    // raw value, or null when absent/empty) or null so the cell renders as an
    // em dash; never throws.
    getSetpointEventActorInfo() {
        try {
            const extras = this.getFilteredChartExtras();
            const traits = (extras && extras.currentTraits && typeof extras.currentTraits === 'object')
                ? extras.currentTraits
                : null;
            if (!traits || !traits.targetTemperatureSettings) return null;

            const settings = traits.targetTemperatureSettings;
            // Nested actor payload fields, in preference order.
            const NESTED_PAYLOAD_KEYS = ['currentActorInfo', 'actorInfo', 'currentActor'];

            // Collect every object candidate: the settings object itself, all
            // array entries, all object values, all objects found inside
            // arrays stored under object keys, and every nested actor payload
            // of those objects. Never mutates the snapshot.
            const candidates = [];
            const seen = new Set();
            const addCandidate = (obj) => {
                if (!obj || typeof obj !== 'object') return;
                if (seen.has(obj)) return;
                seen.add(obj);
                candidates.push(obj);
            };
            const addNestedPayloads = (obj) => {
                NESTED_PAYLOAD_KEYS.forEach((key) => {
                    const nested = obj[key];
                    if (nested && typeof nested === 'object') addCandidate(nested);
                });
            };

            addCandidate(settings);
            if (Array.isArray(settings)) {
                settings.forEach((entry) => {
                    if (entry && typeof entry === 'object') {
                        addCandidate(entry);
                        addNestedPayloads(entry);
                    }
                });
            } else if (settings && typeof settings === 'object') {
                Object.keys(settings).forEach((key) => {
                    const entry = settings[key];
                    if (Array.isArray(entry)) {
                        entry.forEach((sub) => {
                            if (sub && typeof sub === 'object') {
                                addCandidate(sub);
                                addNestedPayloads(sub);
                            }
                        });
                    } else if (entry && typeof entry === 'object') {
                        addCandidate(entry);
                        addNestedPayloads(entry);
                    }
                });
            }

            // For each candidate extract a method (actorMethod first, then
            // method, then the nested payload's method/actorMethod) and an
            // action time (timeOfAction, then actionTime, then the nested
            // payload's timeOfAction/actionTime/timestamp).
            const isNonEmpty = (value) => value !== undefined && value !== null && value !== '';
            const candidatesWithMethod = [];
            for (let i = 0; i < candidates.length; i++) {
                const entry = candidates[i];
                if (!entry || typeof entry !== 'object') continue;

                // Method: actorMethod first, then method, then the nested
                // payload's method/actorMethod. Time: timeOfAction, then
                // actionTime, then the nested payload's timeOfAction/
                // actionTime/timestamp.
                let method = entry.actorMethod;
                if (!isNonEmpty(method)) method = entry.method;
                let timeOfAction = entry.timeOfAction;
                if (!isNonEmpty(timeOfAction)) timeOfAction = entry.actionTime;
                if (!isNonEmpty(method) || !isNonEmpty(timeOfAction)) {
                    for (let k = 0; k < NESTED_PAYLOAD_KEYS.length; k++) {
                        const nested = entry[NESTED_PAYLOAD_KEYS[k]];
                        if (!nested || typeof nested !== 'object') continue;
                        if (!isNonEmpty(method)) {
                            method = isNonEmpty(nested.method) ? nested.method : nested.actorMethod;
                        }
                        if (!isNonEmpty(timeOfAction)) {
                            timeOfAction = isNonEmpty(nested.timeOfAction)
                                ? nested.timeOfAction
                                : (isNonEmpty(nested.actionTime) ? nested.actionTime : nested.timestamp);
                        }
                        if (isNonEmpty(method) && isNonEmpty(timeOfAction)) break;
                    }
                }

                if (isNonEmpty(method)) {
                    candidatesWithMethod.push({
                        actorMethod: String(method),
                        timeOfAction: isNonEmpty(timeOfAction) ? timeOfAction : null
                    });
                }
            }
            if (!candidatesWithMethod.length) return null;

            // Latest parseable action time wins; no parseable time anywhere
            // falls back to the first candidate with a method.
            const parseTime = (value) => {
                if (value === null || value === undefined || value === '') return null;
                try {
                    if (typeof value === 'number') {
                        return isFinite(value) ? value : null;
                    }
                    if (typeof value.getTime === 'function') {
                        const ms = value.getTime();
                        return isFinite(ms) ? ms : null;
                    }
                    if (typeof value === 'string') {
                        const ms = Date.parse(value);
                        return isFinite(ms) ? ms : null;
                    }
                } catch (err) {
                    return null;
                }
                return null;
            };

            let best = null;
            let bestMs = null;
            for (let i = 0; i < candidatesWithMethod.length; i++) {
                const candidate = candidatesWithMethod[i];
                const ms = parseTime(candidate.timeOfAction);
                if (ms === null) continue;
                if (bestMs === null || ms > bestMs) {
                    best = candidate;
                    bestMs = ms;
                }
            }
            return best || candidatesWithMethod[0];
        } catch (err) {
            return null;
        }
    }

    // Renderer for the setpoint-event table. Reads events from the argument
    // or this.getVisibleSetpointEvents() so the active date filter,
    // hide-gradual and min-delta settings all apply, and never mutates
    // chartExtras. Always sets this.renderedSetpointEventTable to a plain
    // serializable array (never undefined) and only touches the DOM when
    // #setpointEventTableBody actually resolves to an element. When no events
    // qualify, renders a single explicit empty-state row while keeping
    // this.renderedSetpointEventTable = [].
    renderSetpointEventTable(events) {
        const visible = this.getVisibleSetpointEvents(
            Array.isArray(events) ? events : undefined
        );

        const actorInfo = this.getSetpointEventActorInfo();
        const rows = [];

        visible.forEach((event) => {
            if (!event || typeof event !== 'object') return;
            const tsMs = this.getSetpointEventTimestampMs(event);
            const timeText = this.formatSetpointEventTime(tsMs);

            let actorText = '';
            if (actorInfo) {
                actorText = actorInfo.actorMethod;
                if (actorInfo.timeOfAction !== null && actorInfo.timeOfAction !== undefined) {
                    actorText += ` @ ${actorInfo.timeOfAction}`;
                }
            }

            rows.push({
                timeText,
                timestamp: event.timestamp !== undefined ? event.timestamp : null,
                timestampMs: tsMs !== null ? tsMs : null,
                field: event.field !== undefined && event.field !== null ? String(event.field) : '',
                from: event.from !== undefined && event.from !== null ? event.from : null,
                to: event.to !== undefined && event.to !== null ? event.to : null,
                delta: typeof event.delta === 'number' && isFinite(event.delta) ? event.delta : null,
                source: event.source !== undefined && event.source !== null ? String(event.source) : '',
                indoorTemp: typeof event.indoorTemp === 'number' && isFinite(event.indoorTemp) ? event.indoorTemp : null,
                presenceAtEvent: event.presenceAtEvent !== undefined && event.presenceAtEvent !== null ? String(event.presenceAtEvent) : '',
                actorMethod: actorInfo ? actorInfo.actorMethod : '',
                actorTimeOfAction: actorInfo && actorInfo.timeOfAction !== null && actorInfo.timeOfAction !== undefined
                    ? actorInfo.timeOfAction
                    : null
            });
        });

        // Testable contract: plain serializable array, [] when nothing qualifies.
        this.renderedSetpointEventTable = rows;

        try {
            if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') return;
            const tbody = document.getElementById('setpointEventTableBody');
            if (!tbody) return;

            // Clear previous rows. replaceChildren() (with no arguments) is
            // the DOM-standard clear; innerHTML stays as the fallback for
            // exotic stubs.
            if (typeof tbody.replaceChildren === 'function') {
                tbody.replaceChildren();
            } else {
                tbody.innerHTML = '';
            }

            if (!rows.length) {
                // Explicit empty-state row so the table never looks broken.
                const tr = document.createElement('tr');
                const td = document.createElement('td');
                td.textContent = 'No setpoint events match the current filters.';
                tr.appendChild(td);
                tbody.appendChild(tr);
                return;
            }

            rows.forEach((row) => {
                const tr = document.createElement('tr');
                // Tag the row with its event timestamp so a later round can
                // attach click-to-zoom without re-deriving it.
                if (row.timestampMs !== null && typeof tr.dataset === 'object' && tr.dataset !== null) {
                    tr.dataset.timestampMs = String(row.timestampMs);
                }

                const cells = [
                    row.timeText,
                    row.field,
                    `${row.from !== null ? row.from : '—'} → ${row.to !== null ? row.to : '—'}`,
                    row.delta !== null
                        ? `${row.delta >= 0 ? '+' : ''}${row.delta}`
                        : '—',
                    row.source,
                    row.indoorTemp !== null ? String(row.indoorTemp) : '—',
                    row.presenceAtEvent,
                    actorInfo
                        ? (row.actorMethod + (row.actorTimeOfAction !== null && row.actorTimeOfAction !== undefined ? ` @ ${row.actorTimeOfAction}` : ''))
                        : '—'
                ];

                cells.forEach((text) => {
                    const td = document.createElement('td');
                    td.textContent = text;
                    tr.appendChild(td);
                });

                tbody.appendChild(tr);
            });
        } catch (err) {
            // DOM may be unavailable (tests) — the rendered array above is
            // still the testable contract.
        }
    }

    // Collapse/expand the setpoint-event table wrapper. Null-safe and
    // guarded so stub documents in tests never throw.
    toggleSetpointEventTable() {
        this.setpointEventTableCollapsed = !this.setpointEventTableCollapsed;
        try {
            if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') return;
            const wrapper = document.getElementById('setpointEventTableWrapper');
            if (!wrapper || !wrapper.style) return;
            wrapper.style.display = this.setpointEventTableCollapsed ? 'none' : '';
            const toggle = document.getElementById('toggleSetpointEventTable');
            if (toggle) {
                toggle.textContent = this.setpointEventTableCollapsed ? 'Show setpoint events' : 'Hide setpoint events';
            }
        } catch (err) {
            // DOM may be unavailable (tests) — the collapsed flag still flips.
        }
    }

    // Compute a zoom window around a setpoint event timestamp: a default
    // half-width of 15 minutes, widened to always include the nearest
    // neighbouring records in this.data (if any).
    getSetpointEventZoomWindow(timestampMs) {
        const half = 15 * 60 * 1000;
        let startMs = timestampMs - half;
        let endMs = timestampMs + half;
        let beforeTs = null;
        let afterTs = null;
        if (Array.isArray(this.data) && this.data.length > 0) {
            for (const record of this.data) {
                if (!record) continue;
                let recordMs = null;
                if (record.timestamp instanceof Date) {
                    recordMs = record.timestamp.getTime();
                } else if (typeof record.timestamp === 'number') {
                    recordMs = record.timestamp;
                } else if (record.timestamp != null) {
                    recordMs = Date.parse(record.timestamp);
                }
                if (!isFinite(recordMs)) continue;
                if (recordMs <= timestampMs && (beforeTs === null || recordMs > beforeTs)) {
                    beforeTs = recordMs;
                }
                if (recordMs >= timestampMs && (afterTs === null || recordMs < afterTs)) {
                    afterTs = recordMs;
                }
            }
        }
        if (beforeTs !== null) startMs = Math.min(startMs, beforeTs);
        if (afterTs !== null) endMs = Math.max(endMs, afterTs);
        return { startMs, endMs };
    }

    // Zoom all charts and the date filter to a window around a setpoint
    // event. Routes the range through applyDateFilterFromChart (the single
    // owner of range state) and calls chart.zoomScale where available.
    zoomToSetpointEvent(timestampMs) {
        if (typeof timestampMs !== 'number' || !isFinite(timestampMs)) return;
        const { startMs, endMs } = this.getSetpointEventZoomWindow(timestampMs);
        this.lastSetpointEventZoomWindow = { startMs, endMs };
        try {
            if (typeof document !== 'undefined' && document && typeof document.getElementById === 'function') {
                const startInput = document.getElementById('startDate');
                const endInput = document.getElementById('endDate');
                if (startInput) startInput.value = this.formatDateForInput(new Date(startMs));
                if (endInput) endInput.value = this.formatDateForInput(new Date(endMs));
            }
        } catch (err) {
            // DOM may be unavailable (tests) — the zoom window is still stored.
        }
        try {
            this.applyDateFilterFromChart(new Date(startMs), new Date(endMs));
        } catch (err) {
            // Filtering may be unavailable in stub environments.
        }
        try {
            const charts = Object.values(this.charts || {});
            for (const chart of charts) {
                if (chart && typeof chart.zoomScale === 'function') {
                    try {
                        chart.zoomScale('x', { min: startMs, max: endMs }, 'none');
                    } catch (err) {
                        // Ignore individual chart zoom failures.
                    }
                }
            }
        } catch (err) {
            // Charts may be unavailable (tests).
        }
    }

    // Single owner of #presenceEventSection visibility: reveal the section
    // when the event table has rows, hide it otherwise. Guarded so stub
    // documents in tests never throw.
    syncPresenceEventSection(hasRows) {
        try {
            if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') return;
            const section = document.getElementById('presenceEventSection');
            if (!section) return;
            section.style.display = hasRows ? 'block' : 'none';
        } catch (err) {
            // DOM may be unavailable (tests) — visibility is best-effort.
        }
    }

    // Single orchestrating delivery path: snapshot the filtered extras bundle
    // and hand it to every consumer (shading/markers re-read via
    // getFilteredChartExtras(), the event table via renderPresenceEventTable).
    deliverDerivedExtrasToConsumers() {
        const extras = this.getFilteredChartExtras();
        this.renderedChartExtras = {
            setpointEvents: Array.isArray(extras.setpointEvents) ? extras.setpointEvents.slice() : [],
            presenceSpans: Array.isArray(extras.presenceSpans) ? extras.presenceSpans.slice() : [],
            presenceEvents: Array.isArray(extras.presenceEvents) ? extras.presenceEvents.slice() : [],
            currentTraits: extras.currentTraits || {}
        };
        this.renderPresenceEventTable(this.renderedChartExtras);
        this.renderSetpointEventTable(this.renderedChartExtras);
        this.redrawChartsWithDerivedExtras();
        return this.renderedChartExtras;
    }

    // Repaint every existing chart so plugins re-read the freshly delivered
    // derived extras bundle. Defensive: stub charts in tests never throw and
    // one bad chart cannot abort the rest.
    redrawChartsWithDerivedExtras() {
        try {
            Object.values(this.charts || {}).forEach((chart) => {
                try {
                    if (chart && typeof chart.update === 'function') {
                        chart.update('none');
                    }
                } catch (err) {
                    // Never let one bad chart abort the rest.
                }
            });
        } catch (err) {
            // Never let a redraw failure break the delivery path.
        }
    }

    createTemperatureChart(timeSeriesData) {
        const enableHotThreshold = document.getElementById('enableHotThreshold').checked;
        const hotThresholdInput = document.getElementById('hotThreshold').value;
        const hotThresholdValue = parseFloat(hotThresholdInput) || 75;
        const temperatureThreshold = this.temperatureUnit === 'F' ? 
            hotThresholdValue : 
            hotThresholdValue;
        
        const temperatureBackgroundPlugin = {
            id: 'temperatureBackground',
            beforeDraw: (chart) => {
                if (!enableHotThreshold) return;
                
                const ctx = chart.ctx;
                const chartArea = chart.chartArea;
                const yScale = chart.scales.y;
                
                const thresholdY = yScale.getPixelForValue(temperatureThreshold);
                
                if (thresholdY >= chartArea.top && thresholdY <= chartArea.bottom) {
                    ctx.save();
                    ctx.fillStyle = 'rgba(255, 0, 0, 0.1)';
                    ctx.fillRect(
                        chartArea.left,
                        chartArea.top,
                        chartArea.right - chartArea.left,
                        thresholdY - chartArea.top
                    );
                    ctx.restore();
                }
            }
        };

        // Pre-process data to avoid mapping during chart creation. Each point
        // carries its presence state so the tooltip can show it.
        const indoorTempData = [];
        const outdoorTempData = [];
        const coolingTargetData = [];
        const heatingTargetData = [];

        for (let i = 0; i < timeSeriesData.length; i++) {
            const d = timeSeriesData[i];
            const presenceState = this.getPresenceStateForPoint(d);
            indoorTempData.push({ x: d.x, y: d.indoorTemp, presenceState });
            outdoorTempData.push({ x: d.x, y: d.outdoorTemp, presenceState });
            coolingTargetData.push({ x: d.x, y: d.coolingTarget, presenceState });
            heatingTargetData.push({ x: d.x, y: d.heatingTarget, presenceState });
        }

        const datasets = [
            {
                label: 'Indoor Temperature',
                data: indoorTempData,
                borderColor: '#ff6b6b',
                backgroundColor: 'rgba(255, 107, 107, 0.1)',
                borderWidth: 2,
                fill: false,
                tension: 0.3,
                pointRadius: 0,
                pointHoverRadius: 4
            },
            {
                label: 'Outdoor Temperature',
                data: outdoorTempData,
                borderColor: '#4ecdc4',
                backgroundColor: 'rgba(78, 205, 196, 0.1)',
                borderWidth: 2,
                fill: false,
                tension: 0.3,
                pointRadius: 0,
                pointHoverRadius: 4,
                spanGaps: true
            }
        ];

        if (this.showCoolingTarget) {
            datasets.push({
                label: 'Cooling Target',
                data: coolingTargetData,
                borderColor: '#45b7d1',
                backgroundColor: 'rgba(69, 183, 209, 0.1)',
                borderWidth: 2,
                fill: false,
                tension: 0.3,
                borderDash: [5, 5],
                pointRadius: 0,
                pointHoverRadius: 4
            });
        }

        if (this.showHeatingTarget) {
            datasets.push({
                label: 'Heating Target',
                data: heatingTargetData,
                borderColor: '#f39c12',
                backgroundColor: 'rgba(243, 156, 18, 0.1)',
                borderWidth: 2,
                fill: false,
                tension: 0.3,
                borderDash: [5, 5],
                pointRadius: 0,
                pointHoverRadius: 4
            });
        }

        this.charts.temperature = new Chart(document.getElementById('temperatureChart'), {
            type: 'line',
            data: {
                datasets
            },
            options: this.getCommonChartOptions(`Temperature (${this.temperatureUnit === 'F' ? '°F' : '°C'})`),
            plugins: [temperatureBackgroundPlugin, this.createAnomalyMarkerPlugin(), ...this.getDerivedExtrasPlugins()]
        });

        // Append the presence-state line to this chart's tooltip callbacks
        // (getDerivedExtrasPlugins() supplies the single presence shading).
        this.addPresenceTooltipCallback(this.charts.temperature);
    }

    updateTemperatureChart() {
        if (this.charts.temperature) {
            this.charts.temperature.destroy();
        }
        const timeSeriesData = this.getFilteredTimeSeriesData();
        this.createTemperatureChart(timeSeriesData);
    }

    updateTargetChart() {
        // createTargetChart() also destroys any existing instance, so the
        // double destroy here is guarded and idempotent.
        if (this.charts && this.charts.target) {
            try {
                this.charts.target.destroy();
            } catch (err) {
                // Stub charts without destroy() must not break the refresh.
            }
        }
        this.createTargetChart(this.getFilteredTimeSeriesData());
    }

    createTargetChart(timeSeriesData) {
        // Pre-process data to avoid mapping during chart creation. Each point
        // carries its presence state so the tooltip can show it.
        const indoorTempData = [];
        const coolingTargetData = [];
        const heatingTargetData = [];
        const schedCoolingTargetData = [];
        const schedHeatingTargetData = [];
        
        for (let i = 0; i < timeSeriesData.length; i++) {
            const d = timeSeriesData[i];
            const presenceState = this.getPresenceStateForPoint(d);
            indoorTempData.push({ x: d.x, y: d.indoorTemp, presenceState });
            coolingTargetData.push({ x: d.x, y: d.coolingTarget, presenceState });
            heatingTargetData.push({ x: d.x, y: d.heatingTarget, presenceState });
            schedCoolingTargetData.push({ x: d.x, y: d.schedCoolingTarget ?? null, presenceState });
            schedHeatingTargetData.push({ x: d.x, y: d.schedHeatingTarget ?? null, presenceState });
        }
        
        const datasets = [
            {
                label: 'Indoor Temperature',
                data: indoorTempData,
                borderColor: '#ff6b6b',
                backgroundColor: 'rgba(255, 107, 107, 0.1)',
                borderWidth: 2,
                fill: false,
                tension: 0.3,
                pointRadius: 0,
                pointHoverRadius: 4
            },
            {
                label: 'Cooling Target',
                data: coolingTargetData,
                borderColor: '#45b7d1',
                backgroundColor: 'rgba(69, 183, 209, 0.1)',
                borderWidth: 2,
                fill: false,
                stepped: 'before',
                pointRadius: 0,
                pointHoverRadius: 4
            },
            {
                label: 'Heating Target',
                data: heatingTargetData,
                borderColor: '#f39c12',
                backgroundColor: 'rgba(243, 156, 18, 0.1)',
                borderWidth: 2,
                fill: false,
                stepped: 'before',
                pointRadius: 0,
                pointHoverRadius: 4
            }
        ];
        
        if (this.showSchedCoolingTarget) {
            datasets.push({
                label: 'Scheduled Cooling Target',
                data: schedCoolingTargetData,
                borderColor: '#9fd7e8',
                backgroundColor: 'rgba(159, 215, 232, 0.1)',
                borderWidth: 2,
                fill: false,
                stepped: 'before',
                borderDash: [5, 5],
                pointRadius: 0,
                pointHoverRadius: 4,
                tension: 0,
                spanGaps: false
            });
        }
        
        if (this.showSchedHeatingTarget) {
            datasets.push({
                label: 'Scheduled Heating Target',
                data: schedHeatingTargetData,
                borderColor: '#f8c97b',
                backgroundColor: 'rgba(248, 201, 123, 0.1)',
                borderWidth: 2,
                fill: false,
                stepped: 'before',
                borderDash: [5, 5],
                pointRadius: 0,
                pointHoverRadius: 4,
                tension: 0,
                spanGaps: false
            });
        }
        
        // Defensive: destroy any existing instance on this canvas before
        // assigning a new Chart, or Chart.js throws 'Canvas is already in use'.
        this.charts = this.charts || {};
        if (this.charts.target) {
            try {
                if (typeof this.charts.target.destroy === 'function') {
                    this.charts.target.destroy();
                }
            } catch (err) {
                // Stub chart without a working destroy() — keep going.
            }
            this.charts.target = null;
        }

        this.charts.target = new Chart(document.getElementById('targetChart'), {
            type: 'line',
            data: {
                datasets
            },
            options: this.getCommonChartOptions(`Temperature (${this.temperatureUnit === 'F' ? '°F' : '°C'})`),
            plugins: this.getDerivedExtrasPlugins()
        });

        // Append the presence-state line to this chart's tooltip callbacks.
        this.addPresenceTooltipCallback(this.charts.target);
    }

    createHumidityChart(timeSeriesData) {
        // Pre-process data to avoid mapping during chart creation
        const indoorHumidityData = [];
        const outdoorHumidityData = [];
        
        for (let i = 0; i < timeSeriesData.length; i++) {
            const d = timeSeriesData[i];
            indoorHumidityData.push({ x: d.x, y: d.indoorHumidity });
            outdoorHumidityData.push({ x: d.x, y: d.outdoorHumidity });
        }
        
        this.charts.humidity = new Chart(document.getElementById('humidityChart'), {
            type: 'line',
            data: {
                datasets: [
                    {
                        label: 'Indoor Humidity',
                        data: indoorHumidityData,
                        borderColor: '#9b59b6',
                        backgroundColor: 'rgba(155, 89, 182, 0.1)',
                        borderWidth: 2,
                        fill: false,
                        tension: 0.3,
                        pointRadius: 0,
                        pointHoverRadius: 4
                    },
                    {
                        label: 'Outdoor Humidity',
                        data: outdoorHumidityData,
                        borderColor: '#3498db',
                        backgroundColor: 'rgba(52, 152, 219, 0.1)',
                        borderWidth: 2,
                        fill: false,
                        tension: 0.3,
                        pointRadius: 0,
                        pointHoverRadius: 4,
                        spanGaps: true
                    }
                ]
            },
            options: this.getCommonChartOptions('Humidity (%)')
        });
    }

    createRuntimeChart(timeSeriesData) {
        // Pre-process runtime data to avoid mapping during aggregation
        const runtimeData = [];
        for (let i = 0; i < timeSeriesData.length; i++) {
            const d = timeSeriesData[i];
            runtimeData.push({
                x: d.x,
                coolingTime: d.coolingTime,
                heatingTime: d.heatingTime
            });
        }
        
        if (this.dataWorker && runtimeData.length > 1000) {
            // Use worker for large datasets
            this.dataWorker.postMessage({
                type: 'aggregateRuntime',
                data: {
                    runtimeData: runtimeData,
                    aggregationType: this.runtimeAggregation,
                    timeZone: this.getDisplayTimeZone()
                }
            });
        } else {
            // Process synchronously for small datasets
            const aggregatedRuntimeData = this.aggregateRuntimeData(runtimeData, this.runtimeAggregation, this.getDisplayTimeZone());
            this.updateRuntimeChartWithData(aggregatedRuntimeData, this.runtimeAggregation);
        }
    }

    updateRuntimeChart() {
        const timeSeriesData = this.getFilteredTimeSeriesData();
        this.createRuntimeChart(timeSeriesData);
    }

    // Rebuild only the Presence / Away chart from the current filtered time
    // series. Null-safe under stub documents: missing document/canvas is a
    // no-op, never a throw.
    updatePresenceChart() {
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
        const canvas = document.getElementById('presenceChart');
        if (!canvas) return;
        if (typeof this.createPresenceChart !== 'function') return;
        const filtered = this.getFilteredTimeSeriesData();
        this.createPresenceChart(filtered);
    }

    // Combined refresh used when the runtime aggregation selector changes:
    // read the filtered time series ONCE and rebuild both the runtime chart
    // and (when its canvas exists) the Presence / Away chart from that same
    // array. Documents without #presenceChart rebuild only the runtime chart.
    refreshRuntimeAggregationCharts() {
        const filtered = this.getFilteredTimeSeriesData();
        if (typeof this.createRuntimeChart === 'function') {
            this.createRuntimeChart(filtered);
        }
        if (typeof document !== 'undefined' && typeof document.getElementById === 'function' && document.getElementById('presenceChart')) {
            if (typeof this.createPresenceChart === 'function') {
                this.createPresenceChart(filtered);
            }
        }
    }

    // Away counters on prepared points are seconds (Nest convention, see
    // test/appChartPayload.test.js: manual 900 / auto 600 for 15-minute
    // intervals). Missing/absent/non-finite counters count as 0.
    awaySecondsToMinutes(value) {
        if (typeof value !== 'number' || !isFinite(value) || value <= 0) return 0;
        return value / 60;
    }

    // Bucket width in minutes for the current runtime aggregation control
    // (same reader createRuntimeChart uses: this.runtimeAggregation).
    getPresenceBucketMinutes() {
        switch (this.runtimeAggregation) {
            case 'hourly':
                return 60;
            case 'daily':
                return 60 * 24;
            case 'weekly':
                return 60 * 24 * 7;
            case '15min':
            default:
                return 15;
        }
    }

    // Zoned bucket unit for computeZonedBucket(); '15min' has no zoned
    // bucketing (matches aggregateRuntimeData behavior).
    getPresenceBucketUnit() {
        switch (this.runtimeAggregation) {
            case 'hourly':
                return 'hourly';
            case 'daily':
                return 'daily';
            case 'weekly':
                return 'weekly';
            default:
                return null;
        }
    }

    // Keep the ~30-day coverage note in sync. Null-safe under stub
    // documents; never throws. When no structuremode presenceEvents exist
    // the note makes explicit that no exact transition log is available.
    syncPresenceCoverageNote() {
        try {
            if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
            const note = document.getElementById('presenceCoverageNote');
            if (!note) return;
            const extras = this.getFilteredChartExtras();
            const events = (extras && Array.isArray(extras.presenceEvents)) ? extras.presenceEvents : [];
            const base = 'Presence transitions come from homeaway_history, which covers only the last ~30 days of this export. Home / auto-away / manual-away time is derived from the HVAC runtime away counters.';
            if (events.length === 0) {
                note.textContent = base + ' No exact transition log is available for this export.';
            } else {
                note.textContent = base;
            }
            note.style.display = '';
        } catch (err) {
            // DOM may be unavailable (tests) — visibility is best-effort.
        }
    }

    createPresenceChart(timeSeriesData) {
        // Defensive: stub documents / missing canvas must not throw.
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
        const canvas = document.getElementById('presenceChart');
        if (!canvas) return;

        this.syncPresenceCoverageNote();

        const points = Array.isArray(timeSeriesData) ? timeSeriesData : [];
        const bucketUnit = this.getPresenceBucketUnit();
        const timeZone = this.getDisplayTimeZone();

        // Bucket observed coverage segments with the same zoned bucketing the
        // runtime chart uses so '15min'/'hour'/'day' buckets line up. Home is
        // the observed coverage left after recorded away minutes — never a
        // nominal bucket width minus away. The segments already arrive
        // window-clipped and proportionally scaled from the shared coverage
        // model (computePresenceCoverage applies the activeDateRange window),
        // so stats and chart read one shared coverage computation.
        const segments = this.getPresenceCoverageSegments({ points });

        const bucketed = new Map();
        for (const seg of segments) {
            if (!seg || !(seg.coverageMs > 0)) continue;
            const start = (typeof seg.startMs === 'number' && isFinite(seg.startMs))
                ? seg.startMs : seg.ms;
            if (typeof start !== 'number' || !isFinite(start)) continue;
            const end = start + seg.coverageMs;
            const bucket = bucketUnit
                ? computeZonedBucket(start, bucketUnit, timeZone)
                : { key: start, start };
            let entry = bucketed.get(bucket.key);
            if (!entry) {
                entry = { x: bucket.start, homeMs: 0, autoAwayMs: 0, manualAwayMs: 0, coverageStart: start, coverageEnd: start };
                bucketed.set(bucket.key, entry);
            }
            entry.homeMs += (isFinite(seg.homeMs) ? seg.homeMs : 0);
            entry.autoAwayMs += (isFinite(seg.autoAwayMs) ? seg.autoAwayMs : 0);
            entry.manualAwayMs += (isFinite(seg.manualAwayMs) ? seg.manualAwayMs : 0);
            entry.coverageStart = Math.min(entry.coverageStart, start);
            entry.coverageEnd = Math.max(entry.coverageEnd, end);
        }

        const sorted = Array.from(bucketed.values()).sort((a, b) => a.x - b.x);
        const homeData = [];
        const autoAwayData = [];
        const manualAwayData = [];
        for (const entry of sorted) {
            homeData.push({ x: new Date(entry.x), y: Math.max(0, entry.homeMs / 60000) });
            autoAwayData.push({ x: new Date(entry.x), y: Math.max(0, entry.autoAwayMs / 60000) });
            manualAwayData.push({ x: new Date(entry.x), y: Math.max(0, entry.manualAwayMs / 60000) });
        }

        // X-domain: min covers the first covered segment start, every plotted
        // bucket start (bars are drawn at entry.x, so a mid-bucket filter
        // start must not clip the first bar), the active window start, and any
        // in-range presence transition timestamps; max covers the last covered
        // end, the active window end, and any in-range presence transition
        // timestamps. That guarantees every timestamp the
        // presenceTransitionMarkers plugin draws lies inside the scale range
        // (the plugin's own min/max skip stays unchanged). Uses the bucketed
        // (filter-clipped) segments.
        let domainMin = null;
        let domainMax = null;
        for (const entry of bucketed.values()) {
            const entryMin = (typeof entry.x === 'number' && isFinite(entry.x))
                ? Math.min(entry.coverageStart, entry.x)
                : entry.coverageStart;
            domainMin = (domainMin === null) ? entryMin : Math.min(domainMin, entryMin);
            domainMax = (domainMax === null) ? entry.coverageEnd : Math.max(domainMax, entry.coverageEnd);
        }
        // Gate-2 invariant (b): the x-domain must contain every plotted bucket
        // x, including a first bucket whose zoned bucket start precedes the
        // first covered segment / active-filter start. domainMin therefore
        // takes min(coverageStart, entry.x) per bucket above, and must NOT be
        // reverted to the coverageStart-only form.
        // Fold in the active filter window bounds so the scale always spans
        // the selection even when coverage is sparse.
        const window = this.getPresenceCoverageWindow();
        const windowStart = (window && typeof window.startMs === 'number' && isFinite(window.startMs)) ? window.startMs : null;
        const windowEnd = (window && typeof window.endMs === 'number' && isFinite(window.endMs)) ? window.endMs : null;
        if (windowStart !== null) {
            domainMin = (domainMin === null) ? windowStart : Math.min(domainMin, windowStart);
        }
        if (windowEnd !== null) {
            domainMax = (domainMax === null) ? windowEnd : Math.max(domainMax, windowEnd);
        }
        // Fold in in-range presence transition timestamps so a transition
        // inside the selection is never clipped by bucket starts. Malformed
        // extras must never throw or widen the domain.
        try {
            const extras = this.getFilteredChartExtras();
            const events = (extras && Array.isArray(extras.presenceEvents)) ? extras.presenceEvents : [];
            for (const ev of events) {
                if (!ev || typeof ev !== 'object') continue;
                let ms = null;
                if (typeof ev.timestampMs === 'number' && isFinite(ev.timestampMs)) {
                    ms = ev.timestampMs;
                } else if (ev.timestamp !== undefined && ev.timestamp !== null) {
                    const parsed = (ev.timestamp instanceof Date) ? ev.timestamp.getTime() : Date.parse(String(ev.timestamp));
                    if (!isNaN(parsed)) ms = parsed;
                }
                if (ms === null || !isFinite(ms)) continue;
                if (windowStart !== null && ms < windowStart) continue;
                if (windowEnd !== null && ms > windowEnd) continue;
                domainMin = (domainMin === null) ? ms : Math.min(domainMin, ms);
                domainMax = (domainMax === null) ? ms : Math.max(domainMax, ms);
            }
        } catch (err) {
            // Extras unavailable; keep the bucket/window-derived domain.
        }
        const xScaleOptions = { stacked: true };
        if (domainMin !== null && domainMax !== null && isFinite(domainMin) && isFinite(domainMax)) {
            xScaleOptions.min = domainMin;
            xScaleOptions.max = domainMax;
        }

        // Chart-local plugin: vertical markers at exact presence transitions
        // from the filtered derived extras. Draws nothing when the array is
        // empty or an event falls outside the visible x-scale range.
        const viewer = this;
        const presenceTransitionMarkers = {
            id: 'presenceTransitionMarkers',
            afterDatasetsDraw: (chart) => {
                try {
                    const extras = viewer.getFilteredChartExtras();
                    const events = (extras && Array.isArray(extras.presenceEvents)) ? extras.presenceEvents : [];
                    if (events.length === 0) return;
                    const xScale = chart.scales && chart.scales.x;
                    const chartArea = chart.chartArea;
                    if (!xScale || !chartArea) return;
                    const min = xScale.min;
                    const max = xScale.max;
                    const ctx = chart.ctx;
                    ctx.save();
                    ctx.strokeStyle = 'rgba(120, 80, 200, 0.85)';
                    ctx.lineWidth = 1.5;
                    ctx.setLineDash([4, 3]);
                    for (const ev of events) {
                        if (!ev) continue;
                        let ms = ev.timestampMs;
                        if (typeof ms !== 'number' || !isFinite(ms)) {
                            const parsed = new Date(ev.timestamp).getTime();
                            ms = isFinite(parsed) ? parsed : NaN;
                        }
                        if (!isFinite(ms)) continue;
                        // Skip events outside the chart's x-scale range so
                        // markers clear when a filter excludes them.
                        if (ms < min || ms > max) continue;
                        const px = xScale.getPixelForValue(ms);
                        if (px < chartArea.left || px > chartArea.right) continue;
                        ctx.beginPath();
                        ctx.moveTo(px, chartArea.top);
                        ctx.lineTo(px, chartArea.bottom);
                        ctx.stroke();
                    }
                    ctx.restore();
                } catch (err) {
                    // Never let marker drawing break the chart.
                }
            }
        };

        if (this.charts.presence && typeof this.charts.presence.destroy === 'function') {
            try { this.charts.presence.destroy(); } catch (err) { /* stub chart */ }
        }

        this.charts.presence = new Chart(canvas, {
            type: 'bar',
            data: {
                datasets: [
                    {
                        label: 'Home (minutes)',
                        data: homeData,
                        backgroundColor: 'rgba(76, 175, 124, 0.7)',
                        borderColor: '#4caf7c',
                        borderWidth: 1,
                        stack: 'presence'
                    },
                    {
                        label: 'Auto-Away (minutes)',
                        data: autoAwayData,
                        backgroundColor: 'rgba(255, 152, 0, 0.7)',
                        borderColor: '#ff9800',
                        borderWidth: 1,
                        stack: 'presence'
                    },
                    {
                        label: 'Manual-Away (minutes)',
                        data: manualAwayData,
                        backgroundColor: 'rgba(244, 67, 54, 0.7)',
                        borderColor: '#f44336',
                        borderWidth: 1,
                        stack: 'presence'
                    }
                ]
            },
            options: {
                ...this.getCommonChartOptions('Minutes'),
                scales: {
                    ...this.getCommonChartOptions('Minutes').scales,
                    x: {
                        ...this.getCommonChartOptions('Minutes').scales.x,
                        ...xScaleOptions
                    },
                    y: {
                        ...this.getCommonChartOptions('Minutes').scales.y,
                        stacked: true,
                        beginAtZero: true
                    }
                }
            },
            plugins: [presenceTransitionMarkers]
        });
    }

    updateRuntimeChartWithData(aggregatedData, aggregationType) {
        const runtimeLabel = this.getRuntimeChartLabel();
        
        if (this.charts.runtime) {
            this.charts.runtime.destroy();
        }
        
        this.charts.runtime = new Chart(document.getElementById('runtimeChart'), {
            type: 'bar',
            data: {
                datasets: [
                    {
                        label: `Cooling Time (${aggregationType === '15min' ? 'minutes' : 'hours'})`,
                        data: aggregatedData.map(d => ({ 
                            x: d.x, 
                            y: this.convertRuntimeForDisplay(d.coolingTime, aggregationType)
                        })),
                        backgroundColor: 'rgba(69, 183, 209, 0.7)',
                        borderColor: '#45b7d1',
                        borderWidth: 1
                    },
                    {
                        label: `Heating Time (${aggregationType === '15min' ? 'minutes' : 'hours'})`,
                        data: aggregatedData.map(d => ({ 
                            x: d.x, 
                            y: this.convertRuntimeForDisplay(d.heatingTime, aggregationType)
                        })),
                        backgroundColor: 'rgba(243, 156, 18, 0.7)',
                        borderColor: '#f39c12',
                        borderWidth: 1
                    }
                ]
            },
            options: {
                ...this.getCommonChartOptions(runtimeLabel),
                scales: {
                    ...this.getCommonChartOptions(runtimeLabel).scales,
                    x: {
                        ...this.getCommonChartOptions(runtimeLabel).scales.x,
                        stacked: true
                    },
                    y: {
                        ...this.getCommonChartOptions(runtimeLabel).scales.y,
                        stacked: true
                    }
                }
            },
            plugins: [this.createAnomalyMarkerPlugin(), ...this.getDerivedExtrasPlugins()]
        });
    }

    createCorrelationChart(timeSeriesData) {
        // Pre-process correlation data to avoid mapping during aggregation
        const correlationData = [];
        for (let i = 0; i < timeSeriesData.length; i++) {
            const d = timeSeriesData[i];
            correlationData.push({
                x: d.x,
                outdoorTemp: d.outdoorTemp,
                coolingTime: d.coolingTime,
                heatingTime: d.heatingTime
            });
        }
        
        if (this.dataWorker && correlationData.length > 1000) {
            // Use worker for large datasets
            this.dataWorker.postMessage({
                type: 'aggregateTemperature',
                data: {
                    temperatureData: correlationData,
                    aggregationType: this.correlationAggregation,
                    timeZone: this.getDisplayTimeZone()
                }
            });
        } else {
            // Process synchronously for small datasets
            const aggregatedCorrelationData = this.aggregateTemperatureData(correlationData, this.correlationAggregation, this.getDisplayTimeZone());
            this.updateCorrelationChartWithData(aggregatedCorrelationData, this.correlationAggregation);
        }
    }

    updateCorrelationChart() {
        const timeSeriesData = this.getFilteredTimeSeriesData();
        this.createCorrelationChart(timeSeriesData);
    }

    updateCorrelationChartWithData(aggregatedData, aggregationType) {
        const correlationRuntimeLabel = this.getRuntimeChartLabel();
        const correlationTempLabel = `Temperature (${this.temperatureUnit === 'F' ? '°F' : '°C'})`;
        
        if (this.charts.correlation) {
            this.charts.correlation.destroy();
        }
        
        this.charts.correlation = new Chart(document.getElementById('correlationChart'), {
            type: 'line',
            data: {
                datasets: [
                    {
                        label: 'Outdoor Temperature',
                        data: aggregatedData.map(d => ({ x: d.x, y: d.outdoorTemp })),
                        borderColor: '#ff9500',
                        backgroundColor: 'rgba(255, 149, 0, 0.1)',
                        borderWidth: 3,
                        fill: false,
                        tension: 0.3,
                        pointRadius: 0,
                        pointHoverRadius: 4,
                        spanGaps: true,
                        yAxisID: 'y'
                    },
                    {
                        label: `Total HVAC Runtime (${aggregationType === '15min' ? 'minutes' : 'hours'})`,
                        data: aggregatedData.map(d => ({ 
                            x: d.x, 
                            y: this.convertRuntimeForDisplay(d.coolingTime + d.heatingTime, aggregationType)
                        })),
                        type: 'bar',
                        backgroundColor: 'rgba(155, 89, 182, 0.6)',
                        borderColor: '#9b59b6',
                        borderWidth: 1,
                        yAxisID: 'y1'
                    },
                    {
                        label: `Cooling Time (${aggregationType === '15min' ? 'minutes' : 'hours'})`,
                        data: aggregatedData.map(d => ({ 
                            x: d.x, 
                            y: this.convertRuntimeForDisplay(d.coolingTime, aggregationType)
                        })),
                        type: 'bar',
                        backgroundColor: 'rgba(69, 183, 209, 0.6)',
                        borderColor: '#45b7d1',
                        borderWidth: 1,
                        yAxisID: 'y1'
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: {
                    intersect: false,
                    mode: 'index'
                },
                plugins: {
                    legend: {
                        position: 'top',
                        labels: {
                            usePointStyle: true,
                            padding: 20
                        }
                    },
                    tooltip: {
                        backgroundColor: 'rgba(0, 0, 0, 0.8)',
                        titleColor: 'white',
                        bodyColor: 'white',
                        borderColor: 'rgba(255, 255, 255, 0.2)',
                        borderWidth: 1,
                        cornerRadius: 8,
                        displayColors: true,
                        callbacks: {
                            title: (tooltipItems) => {
                                return this.formatDateTimeInZone(tooltipItems[0].parsed.x);
                            }
                        }
                    },
                    zoom: {
                        limits: {
                            x: {min: 'original', max: 'original'},
                        },
                        pan: {
                            enabled: true,
                            mode: 'x',
                            modifierKey: 'shift',
                            onPanComplete: (context) => {
                                this.onChartInteraction(context.chart);
                            }
                        },
                        zoom: {
                            wheel: {
                                enabled: false,
                                speed: 0.1,
                            },
                            pinch: {
                                enabled: true
                            },
                            drag: {
                                enabled: true,
                                backgroundColor: 'rgba(102, 126, 234, 0.2)',
                                borderColor: 'rgba(102, 126, 234, 0.8)',
                                borderWidth: 1,
                            },
                            mode: 'x',
                            onZoomComplete: (context) => {
                                this.onChartInteraction(context.chart);
                            }
                        }
                    }
                },
                scales: {
                    x: {
                        type: 'time',
                        adapters: {
                            date: { zone: this.getDisplayTimeZone() }
                        },
                        time: {
                            displayFormats: {
                                hour: 'MMM dd HH:mm',
                                day: 'MMM dd',
                                week: 'MMM dd',
                                month: 'MMM yyyy'
                            }
                        },
                        grid: {
                            color: 'rgba(0, 0, 0, 0.1)'
                        },
                        ticks: {
                            maxTicksLimit: 10
                        }
                    },
                    y: {
                        type: 'linear',
                        display: true,
                        position: 'left',
                        beginAtZero: false,
                        grid: {
                            color: 'rgba(0, 0, 0, 0.1)'
                        },
                        title: {
                            display: true,
                            text: correlationTempLabel,
                            font: {
                                size: 12,
                                weight: 'bold'
                            },
                            color: '#ff9500'
                        },
                        ticks: {
                            color: '#ff9500'
                        }
                    },
                    y1: {
                        type: 'linear',
                        display: true,
                        position: 'right',
                        beginAtZero: true,
                        grid: {
                            drawOnChartArea: false,
                        },
                        title: {
                            display: true,
                            text: correlationRuntimeLabel,
                            font: {
                                size: 12,
                                weight: 'bold'
                            },
                            color: '#9b59b6'
                        },
                        ticks: {
                            color: '#9b59b6'
                        }
                    }
                }
            },
            plugins: this.getDerivedExtrasPlugins()
        });
    }

    recreateChartsWithNewUnits() {
        // When temperature unit changes, we need to regenerate time series data.
        // Route the worker request through prepareChartData() so the rebuilt
        // bundle carries presenceEvents/currentTraits, and preserve the active
        // date range across the chartDataReady reset.
        if (this.dataWorker && this.data.length > 0) {
            if (this.activeDateRange &&
                typeof this.activeDateRange.startMs === 'number' &&
                typeof this.activeDateRange.endMs === 'number') {
                this.pendingRangeRestore = { startMs: this.activeDateRange.startMs, endMs: this.activeDateRange.endMs };
            } else if (this.activeDateRange) {
                // Partial range (only one bound set): preserve the object clone.
                this.pendingRangeRestore = Object.assign({}, this.activeDateRange);
            } else {
                this.pendingRangeRestore = null;
            }
            this.prepareChartData();
        } else {
            // Fallback: regenerate synchronously. Rebuild the FULL cache from
            // every record in this.data via buildPreparedPoint so all points
            // carry the newly selected unit. Invariant: timeSeriesData always
            // covers all of this.data in the current unit, so
            // getFilteredTimeSeriesData() can never serve a stale filtered
            // subset; filteredData/activeDateRange and the derived extras
            // bundle keep the filtered window.
            this.pendingRangeRestore = null;
            this.timeSeriesData = this.data.map(d => this.buildPreparedPoint(d));
            this.createCharts();
        }
    }

    aggregateRuntimeData(data, aggregationType, timeZone) {
        if (aggregationType === '15min') {
            // Return original data for 15-minute intervals
            return data.map(d => ({
                x: d.x,
                coolingTime: d.coolingTime,
                heatingTime: d.heatingTime
            }));
        }

        const aggregated = new Map();
        
        data.forEach(d => {
            const ms = d.x instanceof Date ? d.x.getTime() : new Date(d.x).getTime();
            const { key, start } = computeZonedBucket(ms, aggregationType, timeZone);
            
            if (!aggregated.has(key)) {
                aggregated.set(key, {
                    x: new Date(start),
                    coolingTime: 0,
                    heatingTime: 0,
                    count: 0
                });
            }
            
            const entry = aggregated.get(key);
            entry.coolingTime += d.coolingTime;
            entry.heatingTime += d.heatingTime;
            entry.count++;
        });
        
        return Array.from(aggregated.values()).sort((a, b) => a.x - b.x);
    }

    aggregateTemperatureData(data, aggregationType, timeZone) {
        if (aggregationType === '15min') {
            // Return original data for 15-minute intervals
            return data.map(d => ({
                x: d.x,
                outdoorTemp: d.outdoorTemp,
                coolingTime: d.coolingTime,
                heatingTime: d.heatingTime
            }));
        }

        const aggregated = new Map();
        
        data.forEach(d => {
            const ms = d.x instanceof Date ? d.x.getTime() : new Date(d.x).getTime();
            const { key, start } = computeZonedBucket(ms, aggregationType, timeZone);
            
            if (!aggregated.has(key)) {
                aggregated.set(key, {
                    x: new Date(start),
                    outdoorTemp: 0,
                    outdoorTempCount: 0,
                    coolingTime: 0,
                    heatingTime: 0,
                    count: 0
                });
            }
            
            const entry = aggregated.get(key);
            // Only average valid outdoor temperatures; null/NaN samples (missing
            // weather data) must not poison the average.
            if (d.outdoorTemp != null && Number.isFinite(d.outdoorTemp)) {
                entry.outdoorTemp += d.outdoorTemp;
                entry.outdoorTempCount++;
            }
            entry.coolingTime += d.coolingTime;
            entry.heatingTime += d.heatingTime;
            entry.count++;
        });
        
        // Calculate averages for temperature
        return Array.from(aggregated.values()).map(entry => ({
            x: entry.x,
            outdoorTemp: entry.outdoorTempCount > 0 ? entry.outdoorTemp / entry.outdoorTempCount : null,
            coolingTime: entry.coolingTime,
            heatingTime: entry.heatingTime
        })).sort((a, b) => a.x - b.x);
    }

    getRuntimeChartLabel() {
        switch (this.runtimeAggregation) {
            case 'hourly':
                return 'Runtime (hours)';
            case 'daily':
                return 'Runtime (hours)';
            case 'weekly':
                return 'Runtime (hours)';
            default:
                return 'Runtime (minutes)';
        }
    }

    convertRuntimeForDisplay(minutes, aggregationType) {
        switch (aggregationType) {
            case 'hourly':
            case 'daily':
            case 'weekly':
                return minutes / 60; // Convert to hours
            default:
                return minutes; // Keep as minutes
        }
    }

    // Temperature conversion utilities
    celsiusToFahrenheit(celsius) {
        if (celsius == null || celsius === '' || !Number.isFinite(Number(celsius))) return null;
        return (Number(celsius) * 9/5) + 32;
    }

    fahrenheitToCelsius(fahrenheit) {
        if (fahrenheit == null || fahrenheit === '' || !Number.isFinite(Number(fahrenheit))) return null;
        return (Number(fahrenheit) - 32) * 5/9;
    }

    convertTemperature(temp, fromUnit, toUnit) {
        if (fromUnit === toUnit) return temp;
        if (fromUnit === 'C' && toUnit === 'F') {
            return this.celsiusToFahrenheit(temp);
        }
        if (fromUnit === 'F' && toUnit === 'C') {
            return this.fahrenheitToCelsius(temp);
        }
        return temp;
    }

    getTemperatureForDisplay(temp) {
        // Nest data is in Celsius, convert if needed. Preserve null/missing
        // values so charts render a gap instead of a bogus 32°F point.
        if (temp == null || temp === '' || !Number.isFinite(Number(temp))) return null;
        return this.temperatureUnit === 'F' ? this.celsiusToFahrenheit(temp) : Number(temp);
    }

    updateTemperatureUnits() {
        const unit = this.temperatureUnit === 'F' ? '°F' : '°C';
        document.getElementById('tempUnit1').textContent = unit;
        document.getElementById('tempUnit2').textContent = unit;
        
        // Update the hot threshold input label and value
        const thresholdLabel = document.querySelector('.threshold-input span');
        const thresholdInput = document.getElementById('hotThreshold');
        const currentValue = parseFloat(thresholdInput.value) || 75;
        
        if (unit === '°C') {
            thresholdLabel.textContent = '°C and above';
            // Convert current Fahrenheit value to Celsius if switching to Celsius
            if (thresholdInput.dataset.unit !== 'C') {
                thresholdInput.value = Math.round(this.fahrenheitToCelsius(currentValue));
                thresholdInput.min = Math.round(this.fahrenheitToCelsius(60)); // ~15°C
                thresholdInput.max = Math.round(this.fahrenheitToCelsius(100)); // ~38°C
                thresholdInput.dataset.unit = 'C';
            }
        } else {
            thresholdLabel.textContent = '°F and above';
            // Convert current Celsius value to Fahrenheit if switching to Fahrenheit
            if (thresholdInput.dataset.unit === 'C') {
                thresholdInput.value = Math.round(this.celsiusToFahrenheit(currentValue));
                thresholdInput.min = 60;
                thresholdInput.max = 100;
                thresholdInput.dataset.unit = 'F';
            }
        }
    }

    // Timezone used for displaying/bucketing data: the thermostat's own
    // time_zone from the data, falling back to the viewer's browser timezone.
    getDisplayTimeZone() {
        const tz = this.data && this.data[0] && this.data[0].time_zone;
        if (tz && this.isValidTimeZone(tz)) return tz;
        return (Intl.DateTimeFormat().resolvedOptions().timeZone) || 'UTC';
    }

    isValidTimeZone(tz) {
        try {
            new Intl.DateTimeFormat('en-US', { timeZone: tz });
            return true;
        } catch (e) {
            return false;
        }
    }

    formatDateTimeInZone(ms) {
        const tz = this.getDisplayTimeZone();
        try {
            return new Intl.DateTimeFormat(undefined, {
                timeZone: tz,
                year: 'numeric', month: 'short', day: 'numeric',
                hour: '2-digit', minute: '2-digit'
            }).format(new Date(ms));
        } catch (e) {
            return new Date(ms).toLocaleString();
        }
    }

    getCommonChartOptions(yAxisLabel) {
        return {
            responsive: true,
            maintainAspectRatio: false,
            onClick: (event, elements, chart) => {
                this.handleAnomalyClick(event, chart);
            },
            interaction: {
                intersect: false,
                mode: 'index'
            },
            plugins: {
                legend: {
                    position: 'top',
                    labels: {
                        usePointStyle: true,
                        padding: 20
                    }
                },
                tooltip: {
                    backgroundColor: 'rgba(0, 0, 0, 0.8)',
                    titleColor: 'white',
                    bodyColor: 'white',
                    borderColor: 'rgba(255, 255, 255, 0.2)',
                    borderWidth: 1,
                    cornerRadius: 8,
                    displayColors: true,
                    callbacks: {
                        title: (tooltipItems) => {
                            return this.formatDateTimeInZone(tooltipItems[0].parsed.x);
                        }
                    }
                },
                zoom: {
                    limits: {
                        x: {min: 'original', max: 'original'},
                    },
                    pan: {
                        enabled: true,
                        mode: 'x',
                        modifierKey: 'shift',
                        onPanComplete: (context) => {
                            this.onChartInteraction(context.chart);
                        }
                    },
                    zoom: {
                        wheel: {
                            enabled: false,
                            speed: 0.1,
                        },
                        pinch: {
                            enabled: true
                        },
                        drag: {
                            enabled: true,
                            backgroundColor: 'rgba(102, 126, 234, 0.2)',
                            borderColor: 'rgba(102, 126, 234, 0.8)',
                            borderWidth: 1,
                        },
                        mode: 'x',
                        onZoomComplete: (context) => {
                            this.onChartInteraction(context.chart);
                        }
                    }
                }
            },
            scales: {
                x: {
                    type: 'time',
                    adapters: {
                        date: { zone: this.getDisplayTimeZone() }
                    },
                    time: {
                        displayFormats: {
                            hour: 'MMM dd HH:mm',
                            day: 'MMM dd',
                            week: 'MMM dd',
                            month: 'MMM yyyy'
                        }
                    },
                    grid: {
                        color: 'rgba(0, 0, 0, 0.1)'
                    },
                    ticks: {
                        maxTicksLimit: 10
                    }
                },
                y: {
                    beginAtZero: false,
                    grid: {
                        color: 'rgba(0, 0, 0, 0.1)'
                    },
                    title: {
                        display: true,
                        text: yAxisLabel,
                        font: {
                            size: 12,
                            weight: 'bold'
                        }
                    }
                }
            }
        };
    }

    destroyExistingCharts() {
        Object.values(this.charts).forEach(chart => {
            if (chart) chart.destroy();
        });
        this.charts = {};
    }

    onChartInteraction(chart) {
        // Get the current zoom range from the chart
        const xScale = chart.scales.x;
        if (!xScale) return;
        
        const startTime = new Date(xScale.min);
        const endTime = new Date(xScale.max);
        
        // Keep the derived chart extras consistent with the zoomed window
        // immediately (the debounced point filter below catches up).
        const startMs = startTime instanceof Date ? startTime.getTime() : Number(startTime);
        const endMs = endTime instanceof Date ? endTime.getTime() : Number(endTime);
        this.activeDateRange = {
            startMs: isFinite(startMs) ? startMs : null,
            endMs: isFinite(endMs) ? endMs : null
        };
        this.filteredChartExtras = this.filterDerivedExtras(startMs, endMs);
        this.deliverDerivedExtrasToConsumers();
        
        // Update the date filter inputs to reflect the chart selection
        const startInput = document.getElementById('startDate');
        const endInput = document.getElementById('endDate');
        
        if (startInput && endInput) {
            startInput.value = this.formatDateForInput(startTime);
            endInput.value = this.formatDateForInput(endTime);
            
            // Apply the filter based on chart selection
            this.debouncedUpdate(() => {
                this.applyDateFilterFromChart(startTime, endTime);
            }, 100);
        }
    }

    applyDateFilterFromChart(startDate, endDate) {
        // Filter data based on chart selection
        this.filteredData = this.data.filter(record => 
            record.timestamp >= startDate && record.timestamp <= endDate
        );
        
        if (this.filteredData.length === 0) {
            // Clear any stale derived extras so out-of-range events cannot
            // leak through the consumer getter after an empty range.
            this.filteredChartExtras = {
                setpointEvents: [], presenceSpans: [], presenceEvents: [], currentTraits: {}
            };
            this.derivedExtrasFiltered = true;
            this.showError('No data found in the selected date range');
            return;
        }
        
        // Keep the derived chart extras consistent with the visible window.
        const startMs = startDate instanceof Date ? startDate.getTime() : Number(startDate);
        const endMs = endDate instanceof Date ? endDate.getTime() : Number(endDate);
        this.activeDateRange = {
            startMs: isFinite(startMs) ? startMs : null,
            endMs: isFinite(endMs) ? endMs : null
        };
        this.filteredChartExtras = this.filterDerivedExtras(startMs, endMs);
        this.deliverDerivedExtrasToConsumers();
        
        this.hideError();
        this.updateStats();
        this.updateAIDataPreview();
        this.updateAIActionState();
        
        // Update only non-chart UI elements to avoid zoom conflicts
        // Don't recreate charts as they are already showing the selected range
    }

    resetAllChartsZoom() {
        // Reset zoom on all charts
        Object.values(this.charts).forEach(chart => {
            if (chart && chart.resetZoom) {
                chart.resetZoom();
            }
        });
        
        // Clear the active range; resetDateFilter() below installs the
        // derived reset view (clipped to the available record window) so a
        // zoom reset can never resurrect the full presence log.
        this.activeDateRange = null;
        
        // Reset the date filter
        this.resetDateFilter();
    }

    syncChartZoom(sourceChart) {
        // Sync zoom level across all charts for better UX
        if (!sourceChart || !sourceChart.scales || !sourceChart.scales.x) return;
        
        const xScale = sourceChart.scales.x;
        const min = xScale.min;
        const max = xScale.max;
        
        Object.values(this.charts).forEach(chart => {
            if (chart !== sourceChart && chart.scales && chart.scales.x) {
                chart.zoomScale('x', {min, max}, 'none');
            }
        });
    }

    showLoading(show) {
        const loading = document.getElementById('loading');
        loading.classList.toggle('show', show);
    }

    showError(message) {
        this.hideUploadNotice();
        const error = document.getElementById('error');
        error.textContent = message;
        error.classList.add('show');
    }

    hideError() {
        const error = document.getElementById('error');
        error.classList.remove('show');
    }

    showUploadNotice(message) {
        const notice = document.getElementById('uploadNotice');
        if (!notice || !message) return;
        notice.textContent = message;
        notice.classList.add('show');
    }

    hideUploadNotice() {
        const notice = document.getElementById('uploadNotice');
        if (!notice) return;
        notice.classList.remove('show');
        notice.textContent = '';
    }

    showSections() {
        document.getElementById('filterSection').style.display = 'block';
        document.getElementById('statsSection').style.display = 'grid';
        document.getElementById('chartsSection').style.display = 'block';
        this.syncPresenceEventSection(Array.isArray(this.renderedPresenceEventTable) && this.renderedPresenceEventTable.length > 0);
        this.setUploadCollapsed(true);
    }

    buildUploadSummaryText() {
        const count = this.data.length;
        if (!count) return 'No data loaded.';
        const first = this.data[0].timestamp;
        const last = this.data[this.data.length - 1].timestamp;
        return `✅ ${count.toLocaleString()} records loaded · ${this.formatAnalysisDate(first)} – ${this.formatAnalysisDate(last)}`;
    }

    setUploadCollapsed(collapsed) {
        this.uploadCollapsed = collapsed;
        const section = document.getElementById('uploadSection');
        const body = document.getElementById('uploadSectionBody');
        const summary = document.getElementById('uploadSummary');
        const toggle = document.getElementById('toggleUploadSection');
        const hasData = this.data.length > 0;

        if (!section || !body || !summary || !toggle) return;

        // The toggle only makes sense once there is data to hide.
        toggle.style.display = hasData ? 'inline-block' : 'none';

        if (collapsed && hasData) {
            body.style.display = 'none';
            summary.style.display = 'flex';
            summary.innerHTML = '';
            const label = document.createElement('span');
            label.textContent = this.buildUploadSummaryText();
            const edit = document.createElement('button');
            edit.type = 'button';
            edit.className = 'upload-summary-edit';
            edit.textContent = 'Change file / settings';
            edit.addEventListener('click', () => this.setUploadCollapsed(false));
            summary.appendChild(label);
            summary.appendChild(edit);
            toggle.textContent = 'Show';
        } else {
            this.uploadCollapsed = false;
            body.style.display = 'block';
            summary.style.display = 'none';
            toggle.textContent = 'Hide';
        }
    }

    setupDateFilter() {
        if (this.data.length === 0) return;
        
        const firstDate = this.data[0].timestamp;
        const lastDate = this.data[this.data.length - 1].timestamp;
        
        // Set default values for date inputs
        const startInput = document.getElementById('startDate');
        const endInput = document.getElementById('endDate');
        
        // Format dates for datetime-local input (YYYY-MM-DDTHH:MM)
        // Values follow the active date range (if any) so a restored range
        // (e.g. a worker unit-toggle reply) is not silently widened back to the
        // first record when the user edits only one bound. min/max always
        // describe the full dataset window.
        const range = this.activeDateRange;
        const hasStart = range && typeof range.startMs === 'number' && isFinite(range.startMs);
        const hasEnd = range && typeof range.endMs === 'number' && isFinite(range.endMs);
        startInput.value = this.formatDateForInput(hasStart ? new Date(range.startMs) : firstDate);
        endInput.value = this.formatDateForInput(hasEnd ? new Date(range.endMs) : lastDate);
        
        // Set min/max values
        startInput.min = this.formatDateForInput(firstDate);
        startInput.max = this.formatDateForInput(lastDate);
        endInput.min = this.formatDateForInput(firstDate);
        endInput.max = this.formatDateForInput(lastDate);
    }

    formatDateForInput(date) {
        // Convert to local timezone and format for datetime-local input
        const offset = date.getTimezoneOffset();
        const localDate = new Date(date.getTime() - (offset * 60 * 1000));
        return localDate.toISOString().slice(0, 16);
    }

    applyDateFilter() {
        const startInput = document.getElementById('startDate');
        const endInput = document.getElementById('endDate');
        
        if (!startInput.value || !endInput.value) {
            this.showError('Please select both start and end dates');
            return;
        }
        
        const startDate = new Date(startInput.value);
        const endDate = new Date(endInput.value);
        
        if (startDate >= endDate) {
            this.showError('Start date must be before end date');
            return;
        }
        
        this.filteredData = this.data.filter(record => 
            record.timestamp >= startDate && record.timestamp <= endDate
        );
        
        if (this.filteredData.length === 0) {
            this.showError('No data found in the selected date range');
            return;
        }
        
        // Keep the derived chart extras consistent with the visible window.
        this.activeDateRange = { startMs: startDate.getTime(), endMs: endDate.getTime() };
        this.filteredChartExtras = this.filterDerivedExtras(startDate.getTime(), endDate.getTime());
        this.deliverDerivedExtrasToConsumers();
        
        this.hideError();
        this.updateStats();
        this.createCharts();
        this.updateAIDataPreview();
        this.updateAIActionState();
    }

    resetDateFilter() {
        this.filteredData = [...this.data];
        // Clear the date range, then derive the reset extras view from the
        // available HVAC record window instead of exposing the full presence
        // log: a StructureMode log may start before / end after the records,
        // and those out-of-window events must not leak into the reset view.
        // this.chartExtras keeps the exact full log and is never mutated.
        this.activeDateRange = null;
        const { startMs, endMs } = this.getRecordWindowMs(this.data);
        this.filteredChartExtras = this.filterDerivedExtras(startMs, endMs);
        this.derivedExtrasFiltered = true;
        this.deliverDerivedExtrasToConsumers();
        this.setupDateFilter(); // Reset date inputs to full range
        this.hideError();
        this.updateStats();
        this.createCharts();
        this.updateAIDataPreview();
        this.updateAIActionState();
        
        // Reset zoom on all charts as well
        setTimeout(() => {
            Object.values(this.charts).forEach(chart => {
                if (chart && chart.resetZoom) {
                    chart.resetZoom();
                }
            });
        }, 100);
    }

    applyQuickFilter(days) {
        if (this.data.length === 0) return;
        
        const endDate = this.data[this.data.length - 1].timestamp;
        const startDate = new Date(endDate.getTime() - (days * 24 * 60 * 60 * 1000));
        
        this.filteredData = this.data.filter(record => 
            record.timestamp >= startDate && record.timestamp <= endDate
        );
        
        // Keep the derived chart extras consistent with the visible window.
        this.activeDateRange = { startMs: startDate.getTime(), endMs: endDate.getTime() };
        this.filteredChartExtras = this.filterDerivedExtras(startDate.getTime(), endDate.getTime());
        this.deliverDerivedExtrasToConsumers();
        
        // Update the date inputs to reflect the quick filter
        document.getElementById('startDate').value = this.formatDateForInput(startDate);
        document.getElementById('endDate').value = this.formatDateForInput(endDate);
        
        this.hideError();
        this.updateStats();
        this.createCharts();
        this.updateAIDataPreview();
        this.updateAIActionState();
    }
}

// Initialize the application
document.addEventListener('DOMContentLoaded', () => {
    // Chart.js zoom plugin is automatically registered when loaded via CDN
    // No manual registration needed for CDN loaded plugins
    
    new NestDataViewer();
});
