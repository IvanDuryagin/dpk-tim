import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
// Векторный рендер той же сцены для экспорта листа в SVG (см. captureSceneSvg)
import { SVGRenderer } from 'three/addons/renderers/SVGRenderer.js';

window.__ifcAppReady = true;

let scene, camera, renderer, controls;
// Текущий тип проекции: 'perspective' | 'ortho'
let cameraMode = 'perspective';
// Угол обзора перспективной камеры (он же «виртуальный» fov для ортокамеры)
const DEFAULT_FOV = 60;
// Последний выбранный стандартный вид (синхронизируется с #view-select)
let currentView = 'iso';
// Активная анимация перелёта камеры
let cameraTween = null;
let currentModel = null;
let currentFileName = '';
let highlightMesh = null;
// Меш, который оставлен на сцене в режиме изоляции (null — режим выключен)
let isolatedMesh = null;
const originalMaterials = new Map();
// Исходные цвета материалов GLB — чтобы «По умолчанию» возвращало базовую окраску
const baseMaterialColors = new Map();
// Активный цвет модели (ключ из MODEL_COLORS)
let modelColorMode = 'default';
// Камера сейчас вращается вокруг выбранного элемента (см. selectMesh / clearSelection)
let selectionFocusActive = false;

const raycaster = new THREE.Raycaster();
const mouse = new THREE.Vector2();
const mouseDownPos = { x: 0, y: 0 };
let mouseDownTime = 0;

// Соответствие «меш → элемент .tree-label в левой панели»
const treeLabels = new Map();
// Троттлинг hover-рейкаста для курсора
let lastHoverCheck = 0;

// ==================== Инструменты: линейка и сечение ====================
// Логика инструментов — в конце файла, здесь только состояние,
// которое нужно сценe и общей логике выбора (raycaster).

// Группа со всеми линиями/подписями измерений
const measureGroup = new THREE.Group();
measureGroup.name = 'measurements';

// Группа выносок (СПДС): линия от элемента + горизонтальная полка + текст
const calloutGroup = new THREE.Group();
calloutGroup.name = 'callouts';

// Временные чёрные рёбра стиля «Чертёж»: существуют только на время снимка
// кадра для PDF (см. applyDrawingStyle / restoreDrawingStyle)
const exportEdgeGroup = new THREE.Group();
exportEdgeGroup.name = 'export-edges';
exportEdgeGroup.visible = false;

// Точка-подсказка привязки к вершине. Держим её в отдельной группе,
// чтобы она не участвовала в подсчёте и очистке аннотаций.
const snapIndicatorGroup = new THREE.Group();
snapIndicatorGroup.name = 'snap-indicator';
let snapIndicator = null;

const measureState = {
    active: false,          // режим линейки включён
    pendingPoint: null,     // точка А текущего измерения (Vector3)
    pendingMesh: null,      // элемент, к которому привязана точка А
    previewGroup: null      // группа с «резиновым» размером от А до курсора
};

const calloutState = {
    active: false,          // режим выноски включён
    anchor: null,           // точка привязки к элементу (Vector3)
    anchorMesh: null,       // элемент, к которому привязана выноска
    previewGroup: null,     // группа с «резиновой» выноской до курсора
    awaitingText: false     // открыто модальное окно ввода текста
};

// Выбранная (подсвеченная красным) аннотация: размер или выноска.
// Клик по готовой линии/подписи выбирает её, Delete/Backspace — удаляет.
let selectedAnnotation = null;
const ANNOTATION_SELECT_COLOR = 0xef4444;
const ANNOTATION_SELECT_TEXT = '#dc2626';
// Радиус попадания по линиям и подписям аннотаций (пиксели экрана)
const ANNOTATION_PICK_PIXELS = 7;

const MEASURE_COLOR = 0x20bf6b;
// Высота подписи на экране — доля от высоты вьюпорта
const MEASURE_LABEL_SCALE = 0.045;
// Отступ текста от размерной линии — в пикселях экрана
const MEASURE_LABEL_GAP_PIXELS = 4;
// Полная длина засечки на конце размерной линии (пиксели экрана)
const MEASURE_TICK_PIXELS = 12;
// Отступ текста выноски от её полки (пиксели экрана)
const CALLOUT_GAP_PIXELS = 4;
// Радиус привязки к вершине в пикселях экрана: клик/курсор ближе этого
// расстояния к вершине грани — точка «примагничивается» к ней.
const MEASURE_SNAP_PIXELS = 18;
// Диаметр точки-подсказки привязки на экране (в пикселях, не зависит от масштаба)
const SNAP_INDICATOR_PIXELS = 11;

// Оси сечения задаются в ЛОКАЛЬНЫХ координатах модели (IFC: Z — вверх),
// поэтому «Z» всегда режет по высоте, даже после Y-up разворота сцены.
const SECTION_AXES = {
    x: { dir: new THREE.Vector3(1, 0, 0), label: 'X · ширина' },
    y: { dir: new THREE.Vector3(0, 1, 0), label: 'Y · длина' },
    z: { dir: new THREE.Vector3(0, 0, 1), label: 'Z · высота' }
};

const sectionState = {
    enabled: false,
    axis: 'z',
    position: 0
};

// Плоскость в локальных координатах модели и её мировое представление
// (three.js всегда трактует material.clippingPlanes в мировых координатах)
const sectionPlaneLocal = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
const sectionPlaneWorld = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);

const highlightMaterial = new THREE.MeshBasicMaterial({
    color: 0x60a5fa,
    transparent: true,
    opacity: 0.5,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide
});

// Варианты окраски модели. null — вернуть исходные цвета материалов из GLB.
const MODEL_COLORS = {
    default: null,
    white: '#ffffff',
    blue: '#3b82f6',
    green: '#20bf6b',
    orange: '#f97316'
};

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = String(str);
    return div.innerHTML;
}

function showNotification(message, type = 'success') {
    let container = document.querySelector('.toast-container');
    if (!container) {
        container = document.createElement('div');
        container.className = 'toast-container';
        document.body.appendChild(container);
    }

    const toasts = container.querySelectorAll('.toast');
    if (toasts.length >= 2) {
        const oldest = toasts[0];
        oldest.classList.add('hiding');
        setTimeout(() => oldest.remove(), 300);
    }

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    let icon = type === 'success' 
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2" width="20" height="20"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2" width="20" height="20"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>';

    toast.innerHTML = `${icon} <span>${escapeHtml(message)}</span>`;
    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.add('hiding');
        toast.addEventListener('animationend', () => toast.remove());
    }, 5000);
}

let loadingHideTimer = null;

function showLoading(show, text) {
    const el = document.getElementById('loading-indicator');
    if (!el) return;

    if (loadingHideTimer) {
        clearTimeout(loadingHideTimer);
        loadingHideTimer = null;
    }

    if (show) {
        el.classList.remove('is-hiding');
        el.style.display = 'flex';
        if (text) setLoadingText(text);
        return;
    }

    // Плавно скрываем индикатор: полоска остаётся на последнем значении
    // (обычно 100%), пока оверлей растворяется, и только потом сбрасывается.
    stopSimulatedProgress();
    el.classList.add('is-hiding');
    loadingHideTimer = setTimeout(() => {
        el.style.display = 'none';
        el.classList.remove('is-hiding');
        setLoadingProgress(null);
        loadingHideTimer = null;
    }, 250);
}

function setLoadingText(text) {
    const el = document.querySelector('#loading-indicator .loading-text');
    if (el) el.textContent = text;
}

// percent === null — скрыть полоску (фаза без измеримого прогресса)
function setLoadingProgress(percent) {
    const wrap = document.getElementById('loading-progress');
    const bar = document.getElementById('loading-progress-bar');
    if (!wrap || !bar) return;
    if (percent === null || percent === undefined || !isFinite(percent)) {
        wrap.style.display = 'none';
        bar.style.width = '0%';
        return;
    }
    const value = Math.max(0, Math.min(100, percent));
    wrap.style.display = 'block';
    bar.style.width = value + '%';
}

// ==================== Симулированный прогресс конвертации ====================
// Пока сервер конвертирует IFC, реального прогресса у клиента нет: fetch просто
// ждёт ответа. Чтобы пользователь видел движение, плавно заполняем полоску до
// 90% за ~35 секунд (easeOutQuad — быстрый старт и мягкое замедление).
const SIMULATED_PROGRESS_DURATION = 35000;
const SIMULATED_PROGRESS_LIMIT = 90;
let simulatedProgressRaf = null;

function startSimulatedProgress() {
    stopSimulatedProgress();

    const wrap = document.getElementById('loading-progress');
    if (wrap) wrap.classList.add('simulated');

    const started = performance.now();
    let lastRounded = -1;

    function step() {
        const t = Math.min((performance.now() - started) / SIMULATED_PROGRESS_DURATION, 1);
        // easeOutQuad: движение заметно сразу и плавно замедляется к 90%
        const eased = 1 - (1 - t) * (1 - t);
        const percent = SIMULATED_PROGRESS_LIMIT * eased;

        setLoadingProgress(percent);

        const rounded = Math.round(percent);
        if (rounded !== lastRounded) {
            lastRounded = rounded;
            setLoadingText(`Конвертация модели на сервере... ${rounded}%`);
        }

        simulatedProgressRaf = t < 1 ? requestAnimationFrame(step) : null;
    }

    simulatedProgressRaf = requestAnimationFrame(step);
}

function stopSimulatedProgress() {
    if (simulatedProgressRaf !== null) {
        cancelAnimationFrame(simulatedProgressRaf);
        simulatedProgressRaf = null;
    }
    const wrap = document.getElementById('loading-progress');
    if (wrap) wrap.classList.remove('simulated');
}

// Небольшая пауза, чтобы браузер успел отрисовать финальные 100%
function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Потоковое чтение ответа, чтобы показывать реальный прогресс скачивания GLB.
// Content-Length выставляет server.py; если его нет — отдаём blob без процентов.
async function readResponseBlob(response, onProgress) {
    const total = Number(response.headers.get('Content-Length')) || 0;
    if (!response.body || typeof response.body.getReader !== 'function') {
        return await response.blob();
    }
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        if (onProgress) onProgress(received, total);
    }
    return new Blob(chunks, { type: 'model/gltf-binary' });
}

// Promise-обёртка над GLTFLoader.load с передачей прогресса
function loadGLTF(loader, url, onProgress) {
    return new Promise((resolve, reject) => {
        loader.load(
            url,
            resolve,
            (event) => {
                if (event && event.lengthComputable && event.total > 0) {
                    onProgress(Math.round((event.loaded / event.total) * 100));
                }
            },
            reject
        );
    });
}

function setEmptyState(visible) {
    const el = document.getElementById('empty-state');
    if (!el) return;
    if (visible) el.classList.remove('hidden');
    else el.classList.add('hidden');
}

function initScene() {
    const container = document.getElementById('viewer-container');
    if (!container) return;

    // preserveDrawingBuffer нужен экспорту в PDF: кадр снимается в data URL
    renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        stencil: true,
        preserveDrawingBuffer: true
    });

    renderer.setPixelRatio(window.devicePixelRatio || 1);
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.setClearColor(0x000000, 0);
    // Локальные плоскости отсечения (см. material.clippingPlanes)
    renderer.localClippingEnabled = true;
    // Заливка среза рисуется несколькими проходами (stencil buffer),
    // поэтому буферы очищаем вручную в начале кадра — см. renderFrame()
    renderer.autoClear = false;
    container.appendChild(renderer.domElement);

    scene = new THREE.Scene();
    // Линии и подписи измерений живут в отдельной группе — так их легко
    // очищать и они не попадают в рейкаст по модели
    scene.add(measureGroup);
    // Выноски — отдельная группа: прячутся/чистятся независимо от размеров
    scene.add(calloutGroup);
    // Чёрные рёбра для экспорта в PDF (пустая группа, наполняется на время снимка)
    scene.add(exportEdgeGroup);
    // Точка-подсказка привязки к вершине — тоже вне модели и вне measureGroup
    scene.add(snapIndicatorGroup);
    // Плоскость-заливка среза живёт в собственной сцене: её рисуем отдельным
    // проходом и только по маске трафарета (см. renderFrame)
    initSectionCap();

    camera = createPerspectiveCamera(container.clientWidth / Math.max(container.clientHeight, 1));
    camera.position.set(15, 15, 15);
    createControls(camera);

    scene.add(new THREE.AmbientLight(0xffffff, 0.9));
    scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 0.4));

    const dir1 = new THREE.DirectionalLight(0xffffff, 0.8);
    dir1.position.set(20, 30, 20);
    scene.add(dir1);

    const dir2 = new THREE.DirectionalLight(0xffffff, 0.5);
    dir2.position.set(-20, -15, -20);
    scene.add(dir2);

    window.addEventListener('resize', onResize);
    if (window.ResizeObserver) {
        new ResizeObserver(onResize).observe(container);
    }

    renderer.domElement.addEventListener('mousedown', onCanvasMouseDown);
    renderer.domElement.addEventListener('mouseup', onCanvasMouseUp);
    renderer.domElement.addEventListener('mousemove', onCanvasMouseMove);
    // Двойной клик по выноске — редактирование её текста в модальном окне
    renderer.domElement.addEventListener('dblclick', onCanvasDoubleClick);
    // Курсор ушёл с канвы — прячем точку-подсказку привязки
    renderer.domElement.addEventListener('mouseleave', onCanvasMouseLeave);

    const panelLeft = document.querySelector('.panel-left');
    const panelRight = document.querySelector('.panel-right');
    if (panelLeft) {
        panelLeft.addEventListener('mousedown', onResizerMouseDown);
    }
    if (panelRight) {
        panelRight.addEventListener('mousedown', onResizerMouseDown);
    }

    animate();
}

function onResize() {
    const container = document.getElementById('viewer-container');
    if (!container || !renderer || !camera) return;
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (w === 0 || h === 0) return;

    if (camera.isOrthographicCamera) {
        // У ортокамеры вместо aspect пересчитываем границы фрустума
        updateOrthoFrustum(w / h);
    } else {
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
    }

    renderer.setSize(w, h);
}

function animate() {
    requestAnimationFrame(animate);
    updateCameraTween();
    if (controls) controls.update();
    // Подписи/засечки размеров и выносок держим постоянного размера на экране
    updateAnnotationLayout();
    // Точка-подсказка привязки тоже не должна «распухать» при приближении
    updateSnapIndicatorScale();
    renderFrame();
}

function disposeModel(model) {
    if (!model) return;
    model.traverse((obj) => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
            if (Array.isArray(obj.material)) obj.material.forEach(m => m && m.dispose && m.dispose());
            else if (obj.material.dispose) obj.material.dispose();
        }
    });
}

async function loadIFCFromFile(file) {
    if (!file) return;
    // Серверная конвертация большого IFC может занять 1–2 минуты — сразу
    // сообщаем пользователю, что запрос жив и просто ждёт своей очереди.
    showLoading(true, 'Конвертация модели на сервере... 0%');
    startSimulatedProgress();
    setEmptyState(false);
    clearSelection();

    // Новая модель загружается с исходными цветами: сбрасываем выбор цвета
    // и забываем базовую палитру предыдущей модели.
    baseMaterialColors.clear();
    modelColorMode = 'default';
    const colorSelect = document.getElementById('model-color-select');
    if (colorSelect) colorSelect.value = 'default';

    try {
        if (currentModel) {
            scene.remove(currentModel);
            disposeModel(currentModel);
            currentModel = null;
        }

        const formData = new FormData();
        formData.append('file', file);

        const response = await fetch('/convert', {
            method: 'POST',
            body: formData
        });

        if (!response.ok) {
            if (response.status === 413) {
                throw new Error('Файл слишком большой для обработки сервером.');
            }
            const errText = await response.text();
            throw new Error(errText || 'Ошибка сервера при конвертации');
        }

        // Сервер закончил конвертацию и начал отдавать GLB — больше не
        // симулируем: показываем реальный прогресс скачивания по Content-Length.
        stopSimulatedProgress();
        setLoadingText('Загрузка в браузер: 0%');
        setLoadingProgress(0);

        const blob = await readResponseBlob(response, (received, total) => {
            if (total > 0) {
                const percent = Math.min(100, Math.round((received / total) * 100));
                setLoadingText(`Загрузка в браузер: ${percent}%`);
                setLoadingProgress(percent);
            } else {
                const mb = (received / 1048576).toFixed(1);
                setLoadingText(`Загрузка в браузер: ${mb} МБ`);
                setLoadingProgress(null);
            }
        });

        const url = URL.createObjectURL(blob);
        const loader = new GLTFLoader();
        stopSimulatedProgress();
        setLoadingText('Разбор модели в браузере...');
        setLoadingProgress(0);

        let gltf;
        try {
            gltf = await loadGLTF(loader, url, (percent) => {
                setLoadingText(`Разбор модели: ${percent}%`);
                setLoadingProgress(percent);
            });
        } finally {
            URL.revokeObjectURL(url);
        }

        currentModel = gltf.scene;
        // Запоминаем исходные цвета материалов до любых перекрасок
        captureBaseMaterialColors();
        setLoadingText('Построение сцены...');

        // IFC хранит координаты Z-up (Z — вверх), а three.js работает в Y-up.
        // Поворачиваем корень модели на -90° вокруг X — это стандартное
        // преобразование IFC → glTF. Делаем это ДО центрирования, чтобы
        // габарит ниже считался уже в мировых (Y-up) координатах.
        currentModel.position.set(0, 0, 0);
        currentModel.rotation.set(-Math.PI / 2, 0, 0);
        currentModel.scale.set(1, 1, 1);
        currentModel.updateMatrixWorld(true);

        const box = new THREE.Box3().setFromObject(currentModel);
        if (!box.isEmpty()) {
            const center = box.getCenter(new THREE.Vector3());
            currentModel.position.sub(center);
            currentModel.updateMatrixWorld(true);
        }

        scene.add(currentModel);
        currentFileName = file.name;

        // Отвязываемся от предыдущей модели: измерения и сечение сбрасываем
        clearMeasurements(false);
        setMeasureMode(false);
        resetSection();
        setSectionPanelVisible(true);

        const badge = document.getElementById('file-name-badge');
        if (badge) {
            badge.textContent = file.name;
            badge.style.display = 'inline-flex';
            badge.title = file.name;
        }

        fitView();
        buildSpatialTree(currentModel);

        document.getElementById('properties-panel').innerHTML =
            '<p class="props-empty">Выберите элемент в 3D модели или в дереве слева</p>';

        // Полоска заполняется до 100% и только затем индикатор плавно исчезает
        setLoadingText('Готово');
        setLoadingProgress(100);
        await delay(220);
        showLoading(false);
        showNotification('Модель загружена: ' + file.name, 'success');
    } catch (err) {
        console.error('[Load error]', err);
        showLoading(false);
        setEmptyState(true);
        showNotification('Ошибка: ' + (err.message || 'неизвестная'), 'error');
    }
}

// ==================== Камера: типы, стандартные виды, перелёты ====================

function createPerspectiveCamera(aspect) {
    const cam = new THREE.PerspectiveCamera(DEFAULT_FOV, Math.max(aspect, 0.0001), 0.1, 100000);
    // «Виртуальная» полувысота — нужна при переключении орто → перспектива
    cam.userData.halfHeight = 10;
    return cam;
}

function createOrthographicCamera(halfHeight, aspect, near = 0.1, far = 100000) {
    const h = Math.max(halfHeight, 0.001);
    const cam = new THREE.OrthographicCamera(-h * aspect, h * aspect, h, -h, near, far);
    cam.userData.halfHeight = h;
    cam.zoom = 1;
    cam.updateProjectionMatrix();
    return cam;
}

// Пересчёт границ фрустума ортокамеры под пропорции вьюпорта:
// у ортокамеры нет aspect, поэтому left/right/top/bottom задаются заново.
function updateOrthoFrustum(aspect) {
    if (!camera || !camera.isOrthographicCamera) return;

    let a = aspect;
    if (!a || !isFinite(a) || a <= 0) {
        const container = document.getElementById('viewer-container');
        a = container && container.clientHeight
            ? container.clientWidth / container.clientHeight
            : 1;
    }

    const baseHalfHeight = camera.userData.halfHeight || 10;
    // В узком вьюпорте увеличиваем высоту, чтобы модель влезла и по ширине
    const halfHeight = a < 1 ? baseHalfHeight / a : baseHalfHeight;

    camera.left = -halfHeight * a;
    camera.right = halfHeight * a;
    camera.top = halfHeight;
    camera.bottom = -halfHeight;
    camera.updateProjectionMatrix();
}

// OrbitControls жёстко привязан к камере (сменить её на лету нельзя),
// поэтому при смене проекции контролы пересоздаются, а target и настройки переносятся.
function createControls(cam, target) {
    if (controls) {
        controls.dispose();
        controls = null;
    }

    controls = new OrbitControls(cam, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.screenSpacePanning = true;
    if (target) controls.target.copy(target);
    // Любое действие пользователя (вращение/зум/пан) прерывает автоперелёт
    controls.addEventListener('start', () => {
        cameraTween = null;
    });
    controls.update();
    return controls;
}
// Стандартные виды: offset — смещение камеры от центра модели,
// up — «верх» камеры (для вида сверху стандартный up вырождается),
// extent — габарит модели в плоскости экрана для расчёта дистанции.
const VIEW_PRESETS = {
    iso: {
        offset: new THREE.Vector3(0.7, 0.6, 0.9),
        up: new THREE.Vector3(0, 1, 0),
        extent: (size, maxDim) => maxDim
    },
    top: {
        offset: new THREE.Vector3(0, 1, 0),
        up: new THREE.Vector3(0, 0, -1),
        extent: (size) => Math.max(size.x, size.z)
    },
    front: {
        offset: new THREE.Vector3(0, 0, 1),
        up: new THREE.Vector3(0, 1, 0),
        extent: (size) => Math.max(size.x, size.y)
    },
    right: {
        offset: new THREE.Vector3(1, 0, 0),
        up: new THREE.Vector3(0, 1, 0),
        extent: (size) => Math.max(size.z, size.y)
    }
};

function getModelFrame() {
    if (!currentModel) return null;

    const box = new THREE.Box3().setFromObject(currentModel);
    if (box.isEmpty()) return null;

    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z);
    if (!isFinite(maxDim) || maxDim <= 0) return null;

    return { box, size, center, maxDim };
}

// Дистанция, с которой габарит попадает в кадр (та же формула, что была в fitView)
function fitDistance(extent) {
    const fov = (DEFAULT_FOV * Math.PI) / 180;
    let distance = Math.abs(extent / 2 / Math.tan(fov / 2)) * 2.2;
    if (distance < extent) distance = extent * 1.8;
    return distance;
}

// Установка стандартного вида относительно центра модели
function applyView(viewName, smooth = true) {
    if (!controls) return false;

    const frame = getModelFrame();
    if (!frame) return false;

    const key = VIEW_PRESETS[viewName] ? viewName : 'iso';
    const preset = VIEW_PRESETS[key];
    const extent = preset.extent(frame.size, frame.maxDim) || frame.maxDim;
    const distance = fitDistance(extent);

    const target = frame.center.clone();
    const position = target.clone().addScaledVector(preset.offset, distance);

    camera.up.copy(preset.up);
    camera.near = Math.max(frame.maxDim / 5000, 0.05);
    camera.far = Math.max(frame.maxDim * 100, 2000);

    if (camera.isOrthographicCamera) {
        // Масштаб ортокамеры задаётся размером фрустума, а не дистанцией
        camera.userData.halfHeight = Math.max(
            Math.tan(((DEFAULT_FOV * Math.PI) / 180) / 2) * distance,
            0.001
        );
        camera.zoom = 1;
        updateOrthoFrustum();
    } else {
        camera.updateProjectionMatrix();
    }

    currentView = key;
    syncViewSelect();

    // Стандартный вид возвращает центр вращения к модели — фокус на элементе снят
    selectionFocusActive = false;

    if (smooth) {
        startCameraTween(position, target);
    } else {
        cameraTween = null;
        camera.position.copy(position);
        controls.target.copy(target);
        controls.update();
    }

    return true;
}

function setView(viewName) {
    if (!currentModel) {
        showNotification('Сначала загрузите модель', 'info');
        syncViewSelect();
        return;
    }
    applyView(viewName, true);
}

function fitView() {
    if (!currentModel) {
        showNotification('Сначала загрузите модель', 'info');
        return;
    }
    // Мгновенно, как раньше — используется и при загрузке модели
    applyView('iso', false);
}

function syncViewSelect() {
    const select = document.getElementById('view-select');
    if (select && select.value !== currentView) select.value = currentView;
}

function startCameraTween(position, target, duration = 450) {
    if (!controls) return;
    cameraTween = {
        from: camera.position.clone(),
        to: position.clone(),
        fromTarget: controls.target.clone(),
        toTarget: target.clone(),
        start: performance.now(),
        duration
    };
}

function updateCameraTween() {
    if (!cameraTween || !controls) return;

    const t = Math.min((performance.now() - cameraTween.start) / cameraTween.duration, 1);
    // easeInOutCubic
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

    camera.position.lerpVectors(cameraTween.from, cameraTween.to, e);
    controls.target.lerpVectors(cameraTween.fromTarget, cameraTween.toTarget, e);

    if (t >= 1) cameraTween = null;
}

// Плавно переносит точку вращения камеры (controls.target), не двигая камеру.
// Позиция «from» и «to» совпадают — updateCameraTween двигает только target.
function tweenControlsTarget(target, duration = 450) {
    if (!controls || !target) return;

    cameraTween = {
        from: camera.position.clone(),
        to: camera.position.clone(),
        fromTarget: controls.target.clone(),
        toTarget: target.clone(),
        start: performance.now(),
        duration
    };
}

// Центр меша в мировых координатах — будущая точка вращения камеры
function getMeshCenter(mesh) {
    if (!mesh) return null;
    const box = new THREE.Box3().setFromObject(mesh);
    if (box.isEmpty()) return null;
    return box.getCenter(new THREE.Vector3());
}

// Возвращает центр вращения к габариту всей модели (плавно, без сброса зума)
function resetControlsTargetToModel() {
    if (!controls) return;
    const frame = getModelFrame();
    if (frame) tweenControlsTarget(frame.center);
}

// ==================== Проекция: перспектива / ортогональная ====================

function toggleProjection() {
    if (!renderer || !camera) return;
    switchCameraMode(cameraMode === 'perspective' ? 'ortho' : 'perspective');
}

// Создаёт камеру другого типа, копируя позицию, цель, near/far и масштаб картинки
function switchCameraMode(mode) {
    if (!renderer || !camera || mode === cameraMode) return;

    cameraTween = null;

    const container = document.getElementById('viewer-container');
    const aspect = container && container.clientHeight
        ? container.clientWidth / container.clientHeight
        : 1;
    const fovRad = (DEFAULT_FOV * Math.PI) / 180;

    const prev = camera;
    const target = controls ? controls.target.clone() : new THREE.Vector3();
    const direction = prev.position.clone().sub(target);
    let distance = direction.length();
    if (!isFinite(distance) || distance < 1e-6) {
        direction.set(0.7, 0.6, 0.9);
        distance = direction.length();
    }
    direction.normalize();

    const near = prev.near > 0 ? prev.near : 0.1;
    const far = prev.far > 0 ? prev.far : 100000;

    let next;
    if (mode === 'ortho') {
        // Та же видимая полувысота на плоскости цели — переход без скачка масштаба
        const halfHeight = Math.max(Math.tan(fovRad / 2) * distance, 0.001);
        next = createOrthographicCamera(halfHeight, aspect, near, far);
        next.position.copy(prev.position);
    } else {
        // Из орто в перспективу: подбираем дистанцию под текущий масштаб фрустума
        const baseHalfHeight = (prev.userData.halfHeight || 10) / (prev.zoom || 1);
        const matchDistance = baseHalfHeight / Math.tan(fovRad / 2);
        next = createPerspectiveCamera(aspect);
        next.near = near;
        next.far = far;
        next.position.copy(target).addScaledVector(direction, matchDistance);
    }

    next.up.copy(prev.up);
    next.updateProjectionMatrix();

    camera = next;
    cameraMode = mode;

    // OrbitControls не поддерживает смену камеры — пересоздаём с переносом target
    createControls(camera, target);
    updateProjectionButton();
}

function updateProjectionButton() {
    const isOrtho = cameraMode === 'ortho';

    document.body.classList.toggle('proj-ortho', isOrtho);

    const label = document.getElementById('projection-label');
    if (label) label.textContent = isOrtho ? 'Ортогональная' : 'Перспектива';

    const btn = document.getElementById('projection-toggle');
    if (btn) {
        btn.title = isOrtho
            ? 'Переключить на перспективную проекцию'
            : 'Переключить на ортогональную проекцию';
    }
}




function buildSpatialTree(model) {
    const treeContainer = document.getElementById('ifc-tree');
    if (!treeContainer) return;
    treeContainer.innerHTML = '';
    treeLabels.clear();

    const groups = {};
    model.traverse(child => {
        if (child.isMesh) {
            const meta = child.userData || {};
            const type = meta.Type || 'Элемент';
            if (!groups[type]) groups[type] = [];
            groups[type].push(child);
        }
    });

    if (Object.keys(groups).length === 0) {
        treeContainer.innerHTML = '<p class="tree-empty">Модель пуста</p>';
        return;
    }

    const rootWrap = document.createElement('div');
    rootWrap.className = 'tree-node';
    const rootContent = document.createElement('div');
    rootContent.className = 'tree-node-content';
    rootContent.innerHTML = '<span class="tree-toggle">▾</span><span class="tree-label"><strong>Модель</strong></span>';
    rootWrap.appendChild(rootContent);
    
    const rootChildren = document.createElement('div');
    rootChildren.className = 'tree-children';

    Object.keys(groups).forEach(type => {
        const meshes = groups[type];
        const typeWrap = document.createElement('div');
        typeWrap.className = 'tree-node';
        const typeContent = document.createElement('div');
        typeContent.className = 'tree-node-content';
        typeContent.style.paddingLeft = '20px';
        typeContent.innerHTML = `<span class="tree-toggle">▾</span><span class="tree-label">${type} (${meshes.length})</span>`;
        typeWrap.appendChild(typeContent);

        const meshChildren = document.createElement('div');
        meshChildren.className = 'tree-children';

        meshes.forEach(mesh => {
            const meta = mesh.userData || {};
            const name = meta.Name || 'Без имени';
            
            const mWrap = document.createElement('div');
            mWrap.className = 'tree-node';
            const mContent = document.createElement('div');
            mContent.className = 'tree-node-content';
            mContent.style.paddingLeft = '40px';

            const spacer = document.createElement('span');
            spacer.className = 'tree-spacer';

            const labelEl = document.createElement('span');
            labelEl.className = 'tree-label';
            labelEl.title = name;
            labelEl.textContent = name;

            mContent.appendChild(spacer);
            mContent.appendChild(labelEl);

            // Запоминаем пару «меш → label», чтобы selectMesh мог подсветить элемент дерева
            treeLabels.set(mesh, labelEl);

            mContent.addEventListener('click', (e) => {
                e.stopPropagation();
                selectMesh(mesh);
            });

            mWrap.appendChild(mContent);
            meshChildren.appendChild(mWrap);
        });

        typeContent.querySelector('.tree-toggle').addEventListener('click', (e) => {
            e.stopPropagation();
            meshChildren.classList.toggle('collapsed');
            e.target.textContent = meshChildren.classList.contains('collapsed') ? '▸' : '▾';
        });

        typeWrap.appendChild(meshChildren);
        rootChildren.appendChild(typeWrap);
    });

    rootWrap.appendChild(rootChildren);
    treeContainer.appendChild(rootWrap);
    
    rootContent.querySelector('.tree-toggle').addEventListener('click', (e) => {
        e.stopPropagation();
        rootChildren.classList.toggle('collapsed');
        e.target.textContent = rootChildren.classList.contains('collapsed') ? '▸' : '▾';
    });

    // Если в поиске уже введён запрос — применяем фильтр к новому дереву
    const searchInput = document.getElementById('tree-search');
    if (searchInput) filterTree(searchInput.value);
}

// ===== Поиск по дереву модели =====

// Скрывает элементы дерева, чьи названия не совпадают с запросом.
// Пока запрос не пуст, все ветки раскрываются — результаты видны сразу.
function filterTree(rawQuery) {
    const treeContainer = document.getElementById('ifc-tree');
    if (!treeContainer) return;

    const query = String(rawQuery || '').trim().toLowerCase();

    // Сбрасываем предыдущую фильтрацию
    treeContainer.querySelectorAll('.tree-node').forEach(node => {
        node.style.display = '';
    });

    if (!query) return;

    // Раскрываем все свёрнутые ветки (root + типы элементов)
    treeContainer.querySelectorAll('.tree-children.collapsed').forEach(children => {
        children.classList.remove('collapsed');
        const parentContent = children.previousElementSibling;
        const toggle = parentContent && parentContent.querySelector('.tree-toggle');
        if (toggle) toggle.textContent = '▾';
    });

    // Обходим узлы в обратном порядке: сначала листья, затем их родители,
    // чтобы у ветки уже была известна видимость потомков
    const nodes = treeContainer.querySelectorAll('.tree-node');
    for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i];
        const content = Array.from(node.children).find(el => el.classList.contains('tree-node-content'));
        const childrenWrap = Array.from(node.children).find(el => el.classList.contains('tree-children'));
        const label = content && content.querySelector('.tree-label');
        const labelText = label ? label.textContent.trim().toLowerCase() : '';
        const selfMatch = labelText.includes(query);

        let visible = selfMatch;
        if (!visible && childrenWrap) {
            // Ветка остаётся видимой, если совпал хотя бы один её потомок
            visible = Array.from(childrenWrap.children).some(child => child.style.display !== 'none');
        }

        node.style.display = visible ? '' : 'none';
    }
}

function setupTreeSearch() {
    const input = document.getElementById('tree-search');
    if (!input) return;

    input.addEventListener('input', () => filterTree(input.value));

    // Esc — быстрый сброс поиска
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            input.value = '';
            filterTree('');
        }
    });
}

function onCanvasMouseDown(e) {
    mouseDownPos.x = e.clientX;
    mouseDownPos.y = e.clientY;
    mouseDownTime = Date.now();
}

function onCanvasMouseUp(e) {
    const dx = Math.abs(e.clientX - mouseDownPos.x);
    const dy = Math.abs(e.clientY - mouseDownPos.y);
    const dt = Date.now() - mouseDownTime;
    if (dx < 5 && dy < 5 && dt < 500) {
        handleCanvasClick(e);
    }
}

// Ближайшее ВИДИМОЕ пересечение под курсором.
// Raycaster в three.js не отбрасывает объекты с visible = false, поэтому
// скрытые (в т.ч. изолированные) меши отфильтровываем вручную — иначе клик
// по «пустому месту» попадал бы в невидимую геометрию.
// Возвращаем именно hit (а не меш): для линейки нужна точка попадания.
function findVisibleHit() {
    if (!currentModel) return null;
    const intersects = raycaster.intersectObject(currentModel, true);
    for (const hit of intersects) {
        if (!hit.object || !hit.object.isMesh || !hit.object.visible) continue;
        // Срезанная сечением часть модели тоже не должна ловить клики
        if (sectionState.enabled && sectionPlaneWorld.distanceToPoint(hit.point) < 0) continue;
        return hit;
    }
    return null;
}

// Перевод координат события мыши в нормализованные координаты сцены
function setMouseFromEvent(event) {
    if (!renderer) return;
    const rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
}

function handleCanvasClick(event) {
    if (!currentModel) return;
    setMouseFromEvent(event);
    raycaster.setFromCamera(mouse, camera);

    // Клик по уже готовой аннотации (линия или подпись) — выбираем её:
    // так работают удаление по Delete/Backspace и правка текста выноски.
    // В режимах инструментов клики принадлежат инструменту, иначе точку
    // измерения нельзя было бы поставить рядом с готовым размером.
    const annotation = measureState.active || calloutState.active ? null : pickAnnotation(event);
    if (annotation) {
        selectAnnotation(annotation);
        return;
    }
    clearAnnotationSelection();

    // В режиме линейки клик ставит точку измерения — выделение и изоляция
    // не срабатывают вообще
    if (measureState.active) {
        handleMeasureClick();
        return;
    }

    // В режиме выноски клик ставит точку привязки или полку
    if (calloutState.active) {
        handleCalloutClick();
        return;
    }

    const hit = findVisibleHit();
    if (hit) selectMesh(hit.object);
    else clearSelection();
}

// Курсор-подсказка: pointer над геометрией модели.
// Рейкаст троттлится, чтобы не тормозить на больших IFC-моделях.
function onCanvasMouseMove(event) {
    if (!renderer || !camera || !currentModel) return;
    // Вращение/панорамирование: подсказка привязки не должна «висеть» на месте
    if (event.buttons !== 0) {
        hideSnapIndicator();
        return;
    }

    const now = performance.now();
    if (now - lastHoverCheck < 60) return;
    lastHoverCheck = now;

    setMouseFromEvent(event);
    raycaster.setFromCamera(mouse, camera);

    // В режиме линейки тянем «резиновую» линию от точки А до курсора.
    // Точка под курсором проходит через привязку к вершинам (см. resolveSnapPoint).
    if (measureState.active) {
        const hit = findVisibleHit();
        const snap = hit ? resolveSnapPoint(hit) : null;

        // Подсказка «куда примагнитится клик» — маленькая точка на вершине
        updateSnapIndicator(snap);

        if (measureState.pendingPoint && snap) updateMeasurePreview(snap.point);
        return;
    }

    // В режиме выноски: сначала подсказываем точку привязки, после первого
    // клика — тянем полку за курсором
    if (calloutState.active) {
        const hit = findVisibleHit();
        const snap = hit ? resolveSnapPoint(hit) : null;

        if (calloutState.anchor) {
            updateSnapIndicator(null);
            const shelf = getCalloutShelfPoint(calloutState.anchor, snap);
            if (shelf) updateCalloutPreview(shelf);
        } else {
            updateSnapIndicator(snap);
        }
        return;
    }

    const hovered = findVisibleHit() !== null;
    renderer.domElement.style.cursor = hovered ? 'pointer' : '';
}

// Курсор ушёл с канвы: убираем подсказку привязки, чтобы она не «висела» на сцене
function onCanvasMouseLeave() {
    hideSnapIndicator();
}

// Перетаскивание ручек-разделителей панелей (полоска 4px у внутреннего края
// панели, см. .panel-left::after / .panel-right::after в style.css)
function onResizerMouseDown(event) {
    const panel = event.currentTarget;
    const layout = document.querySelector('.app-layout');
    if (!layout || !panel) return;

    const isLeft = panel.classList.contains('panel-left');
    const isRight = panel.classList.contains('panel-right');
    if (!isLeft && !isRight) return;

    const layoutRect = layout.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    // ручка левой панели — у её правого края, ручка правой панели — у левого (см. ::after в style.css)
    const handleX = isLeft ? panelRect.right : panelRect.left;
    // Порог = ширина ручки (4px) + 1px рамки панели. Шире брать нельзя:
    // иначе зона захвата залезает на системный скроллбар дерева
    if (Math.abs(event.clientX - handleX) > 5) return;

    event.preventDefault();

    const cols = getComputedStyle(layout).gridTemplateColumns.split(/\s+/).map(parseFloat);
    const startLeft = cols[0] || panelRect.width;
    const startRight = cols[2] || panelRect.width;
    const startX = event.clientX;
    const minWidth = 200;
    const maxWidth = Math.max(minWidth, layoutRect.width - 320);

    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    function onMove(ev) {
        const delta = ev.clientX - startX;
        const next = isLeft ? startLeft + delta : startRight - delta;
        const width = Math.min(Math.max(next, minWidth), maxWidth);
        layout.style.gridTemplateColumns = isLeft
            ? `${width}px 1fr ${startRight}px`
            : `${startLeft}px 1fr ${width}px`;
        onResize();
    }

    function onUp() {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        onResize();
    }

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
}

function selectMesh(mesh) {
    if (!mesh) return;

    // Если включён режим изоляции — он переходит на новый элемент:
    // остальные меши остаются скрытыми, а выбранный становится видимым
    const isolationActive = isolatedMesh !== null;

    // Возвращаем материал предыдущему выделенному элементу
    if (highlightMesh && highlightMesh !== mesh && originalMaterials.has(highlightMesh)) {
        highlightMesh.material = originalMaterials.get(highlightMesh);
        originalMaterials.delete(highlightMesh);
    }

    highlightMesh = mesh;

    // Оригинальный материал запоминаем один раз: иначе повторный клик
    // по тому же мешу «запомнит» уже подсвеченный материал
    if (!originalMaterials.has(mesh)) {
        originalMaterials.set(mesh, mesh.material);
    }
    mesh.material = highlightMaterial;

    if (isolationActive) {
        isolatedMesh = mesh;
        applyIsolation();
    }

    // Центр вращения камеры — на выбранном элементе: орбита идёт вокруг него,
    // что удобно для осмотра мелких деталей. Камера при этом не прыгает,
    // updateCameraTween плавно переносит только controls.target.
    const center = getMeshCenter(mesh);
    if (center) {
        selectionFocusActive = true;
        tweenControlsTarget(center);
    }

    const meta = mesh.userData || {};
    renderProperties(mesh, meta);

    // Синхронизируем выделение в дереве (левая панель)
    selectTreeLabel(mesh);
}

// Подсвечивает классом .selected элемент дерева, связанный с мешем.
// mesh === null просто снимает подсветку со всех элементов.
function selectTreeLabel(mesh) {
    document.querySelectorAll('.tree-label.selected').forEach(el => el.classList.remove('selected'));
    if (!mesh) return;

    const labelEl = treeLabels.get(mesh);
    if (!labelEl) return;

    // Элемент может быть скрыт в свёрнутой ветке — раскрываем, иначе подсветку не видно
    revealTreeAncestors(labelEl);
    labelEl.classList.add('selected');

    // Держим выделенный элемент в области видимости левой панели
    if (labelEl.scrollIntoView) labelEl.scrollIntoView({ block: 'nearest' });
}

// Раскрывает все свёрнутые .tree-children над элементом дерева
function revealTreeAncestors(labelEl) {
    let node = labelEl.parentElement;
    while (node) {
        if (node.classList && node.classList.contains('tree-children') && node.classList.contains('collapsed')) {
            node.classList.remove('collapsed');
            const parentContent = node.previousElementSibling;
            const toggle = parentContent && parentContent.querySelector('.tree-toggle');
            if (toggle) toggle.textContent = '▾';
        }
        node = node.parentElement;
    }
}

function clearSelection() {
    // Сбрасываем изоляцию — все элементы модели снова видимы
    if (isolatedMesh) {
        isolatedMesh = null;
        applyIsolation();
    }

    if (highlightMesh && originalMaterials.has(highlightMesh)) {
        highlightMesh.material = originalMaterials.get(highlightMesh);
        originalMaterials.delete(highlightMesh);
    }
    highlightMesh = null;

    // Если камера была «привязана» к элементу — плавно возвращаем центр
    // вращения к габариту всей модели, не сбрасывая текущий зум.
    if (selectionFocusActive) {
        selectionFocusActive = false;
        resetControlsTargetToModel();
    }

    selectTreeLabel(null);

    const panel = document.getElementById('properties-panel');
    if (panel) panel.innerHTML = '<p class="props-empty">Выберите элемент в 3D модели или в дереве слева</p>';
}

// ===== Изоляция выбранного элемента =====

const EYE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>';

// Оставляет на сцене только isolatedMesh. Если режим выключен
// (isolatedMesh === null) — возвращает видимость всем мешам модели
function applyIsolation() {
    if (!currentModel) return;
    currentModel.traverse(obj => {
        if (!obj.isMesh) return;
        obj.visible = !isolatedMesh || obj === isolatedMesh;
    });
    // Размеры и выноски, привязанные к скрытым элементам, тоже убираем:
    // в изоляции они не должны «висеть в воздухе»
    updateAnnotationVisibility();
}

// Переключает режим изоляции для текущего выделенного элемента
function toggleIsolation() {
    if (!highlightMesh) return;

    isolatedMesh = isolatedMesh ? null : highlightMesh;
    applyIsolation();
    updateIsolateButton(document.querySelector('.props-isolate-btn'));
}

// Приводит кнопку изоляции в соответствие с текущим состоянием режима
function updateIsolateButton(btn) {
    if (!btn) return;

    const active = isolatedMesh !== null;
    btn.classList.toggle('isolated', active);
    btn.title = active ? 'Показать все элементы модели' : 'Скрыть всё, кроме выбранного элемента';
    btn.innerHTML = active
        ? `${EYE_OFF_ICON}<span>Показать всё</span>`
        : `${EYE_ICON}<span>Изолировать</span>`;
}

// Габариты меша по осям в метрах: мировые координаты, с учётом трансформаций модели
function getMeshSize(mesh) {
    if (!mesh) return null;

    const box = new THREE.Box3().setFromObject(mesh);
    if (box.isEmpty()) return null;

    const size = box.getSize(new THREE.Vector3());
    return {
        x: size.x.toFixed(2),
        y: size.y.toFixed(2),
        z: size.z.toFixed(2)
    };
}

function renderProperties(mesh, meta) {
    const container = document.getElementById('properties-panel');
    if (!container) return;
    container.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'props-header';

    const name = meta.Name || 'Элемент';
    const type = meta.Type || 'Неизвестно';

    const title = document.createElement('div');
    title.className = 'props-title';
    title.innerHTML = `
        <div class="props-name">${escapeHtml(name)}</div>
        <div class="props-type">${escapeHtml(type)}</div>
    `;
    header.appendChild(title);

    // Кнопка изоляции. Живёт внутри .props-header, поэтому исчезает вместе
    // с ним, когда выделение снято (см. clearSelection)
    const isolateBtn = document.createElement('button');
    isolateBtn.type = 'button';
    isolateBtn.className = 'btn btn-outline props-isolate-btn';
    isolateBtn.addEventListener('click', toggleIsolation);
    header.appendChild(isolateBtn);
    updateIsolateButton(isolateBtn);

    container.appendChild(header);

    // Габариты выбранного элемента (Box3 в мировых координатах, значения в метрах IFC)
    const meshSize = getMeshSize(mesh);
    if (meshSize) {
        const sizeSection = document.createElement('div');
        sizeSection.className = 'props-section-header';
        sizeSection.textContent = 'Габариты (м)';
        container.appendChild(sizeSection);

        const sizeTable = document.createElement('table');
        sizeTable.className = 'props-table';
        [
            ['Ширина (X)', meshSize.x],
            ['Высота (Y)', meshSize.y],
            ['Длина (Z)', meshSize.z]
        ].forEach(([key, value]) => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td class="prop-key">${escapeHtml(key)}</td><td class="prop-value">${value}</td>`;
            sizeTable.appendChild(tr);
        });
        container.appendChild(sizeTable);
    }

    const rows = [];
    for (const key in meta) {
        if (typeof meta[key] === 'string' || typeof meta[key] === 'number') {
            rows.push([key, String(meta[key])]);
        }
    }

    if (rows.length > 0) {
        const section = document.createElement('div');
        section.className = 'props-section-header';
        section.textContent = 'Свойства IFC';
        container.appendChild(section);

        const table = document.createElement('table');
        table.className = 'props-table';
        rows.forEach(([k, v]) => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td class="prop-key">${escapeHtml(k)}</td><td class="prop-value">${escapeHtml(v)}</td>`;
            table.appendChild(tr);
        });
        container.appendChild(table);
    }
}

// ==================== Окраска модели ====================

// Все уникальные материалы модели. У подсвеченного элемента материал временно
// заменён на highlightMaterial, а настоящий лежит в originalMaterials — поэтому
// учитываем и эту коллекцию, иначе цвет «не применился» бы к выделенному мешу.
function collectModelMaterials() {
    const materials = new Set();

    const addMaterial = (material) => {
        if (!material || material === highlightMaterial) return;
        materials.add(material);
    };

    if (currentModel) {
        currentModel.traverse(obj => {
            if (!obj.isMesh || !obj.material) return;
            if (Array.isArray(obj.material)) obj.material.forEach(addMaterial);
            else addMaterial(obj.material);
        });
    }

    originalMaterials.forEach(addMaterial);
    return materials;
}

// Запоминаем исходные цвета материалов сразу после загрузки GLB
function captureBaseMaterialColors() {
    baseMaterialColors.clear();
    collectModelMaterials().forEach(material => {
        if (material.color && material.color.isColor) {
            baseMaterialColors.set(material, material.color.clone());
        }
    });
}

// Применяет цвет ко всем материалам модели. color === null — вернуть исходный.
// highlightMaterial намеренно не трогаем: подсветка выбора всегда голубая.
function applyModelColor(color) {
    collectModelMaterials().forEach(material => {
        if (!material.color || !material.color.isColor) return;

        if (color === null) {
            const base = baseMaterialColors.get(material);
            if (base) material.color.copy(base);
            return;
        }

        material.color.set(color);
    });
}

// Обработчик выпадающего списка «Цвет модели»
function setModelColor(mode) {
    const key = Object.prototype.hasOwnProperty.call(MODEL_COLORS, mode) ? mode : 'default';
    modelColorMode = key;
    applyModelColor(MODEL_COLORS[key]);

    const select = document.getElementById('model-color-select');
    if (select && select.value !== key) select.value = key;
}

function setupModelColorSelect() {
    const select = document.getElementById('model-color-select');
    if (!select) return;
    select.value = modelColorMode;
    select.addEventListener('change', () => setModelColor(select.value));
}

// ==================== Модальные окна (универсальные) ====================
// Одна разметка в index.html (#app-modal) на все сценарии: поля описываются
// схемой, поэтому окно используют ввод текста выноски, его редактирование и
// заполнение штампа перед экспортом в PDF.

let modalState = null;

function isModalOpen() {
    return modalState !== null;
}

function getModalElement(id) {
    return document.getElementById(id);
}

// options: { title, confirmLabel, cancelLabel, hideCancel, layout: 'grid', fields, validate }
// field:   { name, label, type: 'text' | 'textarea', value, placeholder, width: 'full' }
// Возвращает Promise: объект со значениями полей либо null при отмене.
// hideCancel — для окон, где «Отмена» дублирует крестик и Esc (текст выноски).
function openModal(options = {}) {
    const root = getModalElement('app-modal');
    const form = getModalElement('modal-form');
    const body = getModalElement('modal-body');
    const title = getModalElement('modal-title');
    const submit = getModalElement('modal-submit');
    const cancel = getModalElement('modal-cancel');
    const error = getModalElement('modal-error');

    if (!root || !form || !body || !title || !submit || !cancel || !error) {
        // Разметка окна не загружена — не блокируем основной сценарий
        return Promise.resolve(null);
    }

    // Предыдущее окно (если ещё открыто) закрываем как «Отмену»
    if (modalState) closeModal(null);

    const fields = (options.fields || []).map((field) => ({ ...field }));

    modalState = {
        fields,
        validate: typeof options.validate === 'function' ? options.validate : null,
        resolve: null,
        previousFocus: document.activeElement
    };

    title.textContent = options.title || 'Ввод данных';
    submit.textContent = options.confirmLabel || 'Сохранить';
    cancel.textContent = options.cancelLabel || 'Отмена';
    cancel.hidden = !!options.hideCancel;
    error.hidden = true;
    error.textContent = '';

    body.innerHTML = '';
    body.classList.toggle('is-grid', options.layout === 'grid');

    fields.forEach((field) => {
        const wrapper = document.createElement('label');
        wrapper.className = 'modal-field';
        if (field.type === 'textarea' || field.width === 'full') wrapper.classList.add('is-wide');
        wrapper.htmlFor = `modal-field-${field.name}`;

        const label = document.createElement('span');
        label.className = 'modal-field-label';
        label.textContent = field.label || '';

        let input;
        if (field.type === 'textarea') {
            input = document.createElement('textarea');
            input.rows = field.rows || 3;
        } else {
            input = document.createElement('input');
            input.type = 'text';
        }

        input.className = 'modal-input';
        input.id = `modal-field-${field.name}`;
        input.name = field.name;
        input.value = field.value == null ? '' : String(field.value);
        input.placeholder = field.placeholder || '';
        input.autocomplete = 'off';
        input.spellcheck = false;

        wrapper.appendChild(label);
        wrapper.appendChild(input);
        body.appendChild(wrapper);
        field.input = input;
    });

    return new Promise((resolve) => {
        modalState.resolve = resolve;
        root.hidden = false;

        const firstInput = body.querySelector('.modal-input');
        if (firstInput) {
            firstInput.focus();
            if (firstInput.tagName === 'INPUT' && firstInput.select) firstInput.select();
        }
    });
}

function readModalValues(state) {
    const values = {};
    state.fields.forEach((field) => {
        values[field.name] = field.input ? String(field.input.value).trim() : '';
    });
    return values;
}

function showModalError(message) {
    const error = getModalElement('modal-error');
    if (!error) return;
    error.textContent = message || '';
    error.hidden = !message;
}

function closeModal(result) {
    const state = modalState;
    if (!state) return;

    modalState = null;

    const root = getModalElement('app-modal');
    if (root) root.hidden = true;

    showModalError('');

    // Возвращаем фокус туда, откуда окно открыли (кнопка, канва и т.п.)
    if (state.previousFocus && typeof state.previousFocus.focus === 'function') {
        try { state.previousFocus.focus(); } catch (err) { /* элемент мог исчезнуть */ }
    }

    if (state.resolve) state.resolve(result);
}

function submitModal() {
    if (!modalState) return;

    const values = readModalValues(modalState);

    if (modalState.validate) {
        const message = modalState.validate(values);
        if (message) {
            showModalError(message);
            const firstInput = getModalElement('modal-body') ? getModalElement('modal-body').querySelector('.modal-input') : null;
            if (firstInput) firstInput.focus();
            return;
        }
    }

    closeModal(values);
}

// Обработчики окна навешиваются один раз при старте приложения
function setupModals() {
    const form = getModalElement('modal-form');
    if (form) {
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            submitModal();
        });
    }

    const root = getModalElement('app-modal');
    if (root) {
        // Клик по затемнению — «Отмена», клик по карточке — нет
        root.addEventListener('mousedown', (event) => {
            if (event.target === root) closeModal(null);
        });
    }

    document.querySelectorAll('#app-modal [data-modal-cancel]').forEach((button) => {
        button.addEventListener('click', () => closeModal(null));
    });

    // Esc закрывает окно и не «проваливается» в сцену: capture-фаза срабатывает
    // раньше onGlobalKeyDown на window
    document.addEventListener('keydown', (event) => {
        if (!isModalOpen()) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeModal(null);
        }
    }, true);
}

// Окно ввода/редактирования текста выноски. Возвращает строку либо null.
// «Отмена» не нужна: окно закрывают крестиком, кликом по затемнению или Esc.
function openTextModal({ title = 'Текст выноски', value = '', placeholder = '', confirmLabel = 'Сохранить' } = {}) {
    return openModal({
        title,
        confirmLabel,
        hideCancel: true,
        fields: [
            {
                name: 'text',
                label: 'Текст выноски',
                type: 'textarea',
                rows: 2,
                value,
                placeholder
            }
        ],
        validate: (values) => (values.text ? null : 'Введите текст выноски')
    }).then((values) => (values ? values.text : null));
}

// ============== Чертёжные инструменты: размеры и выноски ==============
// Размеры и выноски оформляются как в СПДС/ЕСКД: тонкая линия, засечки под
// 45° на концах размера, текст над линией и горизонтальная полка у выноски.
// Геометрия пересчитывается каждый кадр (updateAnnotationLayout), поэтому
// засечки и полки всегда лежат в плоскости экрана, а подписи не «худеют»
// при отдалении камеры.

function setMeasureMode(active) {
    const on = !!active;

    if (on && !currentModel) {
        showNotification('Сначала загрузите модель', 'info');
        return;
    }

    // Инструменты взаимоисключающие: линейка выключает выноску
    if (on && calloutState.active) setCalloutMode(false);

    // Вне режима линейки подсказка привязки не нужна
    if (!on) hideSnapIndicator();

    if (on === measureState.active) {
        updateToolHint();
        return;
    }

    measureState.active = on;
    // Выключая линейку, убираем незавершённое измерение
    if (!on) cancelPendingMeasurement();

    document.body.classList.toggle('measure-mode', on);

    const btn = document.getElementById('measure-toggle');
    if (btn) btn.classList.toggle('active', on);

    if (renderer && renderer.domElement) {
        renderer.domElement.style.cursor = on ? 'crosshair' : '';
    }

    updateToolHint();
}

function toggleMeasureMode() {
    setMeasureMode(!measureState.active);
}

// Первый клик — точка привязки на элементе, второй — место полки, затем
// ввод текста. Полка строится горизонтально на экране, как в чертеже.
function setCalloutMode(active) {
    const on = !!active;

    if (on && !currentModel) {
        showNotification('Сначала загрузите модель', 'info');
        return;
    }

    // Инструменты взаимоисключающие: выноска выключает линейку
    if (on && measureState.active) setMeasureMode(false);

    if (!on) {
        hideSnapIndicator();
        cancelPendingCallout();
    }

    if (on === calloutState.active) {
        updateToolHint();
        return;
    }

    calloutState.active = on;

    document.body.classList.toggle('callout-mode', on);

    const btn = document.getElementById('callout-toggle');
    if (btn) btn.classList.toggle('active', on);

    if (renderer && renderer.domElement) {
        renderer.domElement.style.cursor = on ? 'crosshair' : '';
    }

    updateToolHint();
}

function toggleCalloutMode() {
    setCalloutMode(!calloutState.active);
}

// Подсказка активного инструмента. Плашка одна на всю рабочую область:
// линейка и выноска одновременно не включаются (см. setMeasureMode).
function updateToolHint() {
    const el = document.getElementById('measure-hint');
    if (!el) return;

    let text = '';
    if (measureState.active) {
        text = measureState.pendingPoint
            ? 'Укажите точку Б · Esc — отмена'
            : 'Кликните по модели, чтобы указать точку А';
    } else if (calloutState.active) {
        text = calloutState.anchor
            ? 'Укажите место полки выноски · Esc — отмена'
            : 'Кликните по элементу — точка привязки выноски';
    }

    el.style.display = text ? 'block' : 'none';
    if (text) el.textContent = text;
}

// Подсказку обновляют обработчики обоих инструментов
function updateMeasureHint() {
    updateToolHint();
}

// ===== Привязка к вершинам (Vertex Snapping) =====

// Сколько мировых единиц приходится на 1 пиксель экрана на глубине точки point.
// Нужно, чтобы радиус привязки и размер точки-подсказки не зависели ни от
// масштаба модели, ни от типа/положения камеры.
function worldUnitsPerPixel(point) {
    if (!camera) return 0;

    const domElement = renderer ? renderer.domElement : null;
    const pixels = domElement ? domElement.clientHeight : 0;
    if (!pixels) return 0;

    if (camera.isOrthographicCamera) {
        const worldHeight = (camera.top - camera.bottom) / (camera.zoom || 1);
        return worldHeight / pixels;
    }

    const depth = point
        ? Math.max(camera.position.distanceTo(point), camera.near || 1e-4)
        : Math.max(camera.position.distanceTo(controls ? controls.target : new THREE.Vector3()), 1e-4);

    const worldHeight = 2 * depth * Math.tan((camera.fov * Math.PI) / 360);
    return worldHeight / pixels;
}

// Ближайшая к точке клика вершина треугольника (face.a / face.b / face.c)
// в МИРОВЫХ координатах. Учитываем матрицу меша и, на всякий случай,
// матрицу инстанса (InstancedMesh из EXT_mesh_gpu_instancing в glTF).
const _snapVertex = new THREE.Vector3();
const _snapInstanceMatrix = new THREE.Matrix4();

function getNearestFaceVertex(hit) {
    if (!hit || !hit.object || !hit.object.isMesh || !hit.point) return null;

    const mesh = hit.object;
    const geometry = mesh.geometry;
    const position = geometry && geometry.attributes ? geometry.attributes.position : null;
    if (!position || !hit.face) return null;

    if (mesh.isInstancedMesh && hit.instanceId !== undefined && hit.instanceId !== null) {
        mesh.getMatrixAt(hit.instanceId, _snapInstanceMatrix);
    } else {
        _snapInstanceMatrix.identity();
    }

    const indices = [hit.face.a, hit.face.b, hit.face.c];
    let nearest = null;
    let nearestDistance = Infinity;

    for (const index of indices) {
        if (!Number.isInteger(index) || index < 0 || index >= position.count) continue;

        _snapVertex.fromBufferAttribute(position, index);
        _snapVertex.applyMatrix4(_snapInstanceMatrix); // локальные → локальные меша
        _snapVertex.applyMatrix4(mesh.matrixWorld);    // → мировые

        const distance = _snapVertex.distanceTo(hit.point);
        if (distance < nearestDistance) {
            nearestDistance = distance;
            nearest = _snapVertex.clone();
        }
    }

    return nearest;
}

// Точка измерения под курсором с учётом привязки:
// если ближайшая вершина грани ближе MEASURE_SNAP_PIXELS пикселей — берём её,
// иначе остаёмся на поверхности (точка попадания луча).
function resolveSnapPoint(hit) {
    if (!hit || !hit.point) return null;

    const vertex = getNearestFaceVertex(hit);
    if (!vertex) return { point: hit.point.clone(), vertex: null, snapped: false };

    const tolerance = worldUnitsPerPixel(vertex) * MEASURE_SNAP_PIXELS;
    if (isFinite(tolerance) && tolerance > 0 && vertex.distanceTo(hit.point) <= tolerance) {
        return { point: vertex.clone(), vertex, snapped: true };
    }

    return { point: hit.point.clone(), vertex, snapped: false };
}

// Маленькая точка-подсказка «куда примагнитится клик».
// Это спрайт, поэтому он всегда развёрнут к камере, а размер на экране
// постоянный (см. updateSnapIndicatorScale).
function createSnapIndicatorSprite() {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const c = size / 2;
    const colorHex = '#' + MEASURE_COLOR.toString(16).padStart(6, '0');

    // тёмная подложка + кольцо цвета измерения + светлый центр:
    // точка читается и на светлой, и на тёмной модели
    ctx.beginPath();
    ctx.arc(c, c, size * 0.36, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.75)';
    ctx.fill();

    ctx.beginPath();
    ctx.arc(c, c, size * 0.36, 0, Math.PI * 2);
    ctx.lineWidth = size * 0.09;
    ctx.strokeStyle = colorHex;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(c, c, size * 0.13, 0, Math.PI * 2);
    ctx.fillStyle = '#f8fafc';
    ctx.fill();

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;

    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: texture,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        toneMapped: false
    }));
    sprite.renderOrder = 16;
    sprite.visible = false;
    return sprite;
}

function getSnapIndicator() {
    if (snapIndicator) return snapIndicator;
    snapIndicator = createSnapIndicatorSprite();
    snapIndicatorGroup.add(snapIndicator);
    return snapIndicator;
}

// snap — результат resolveSnapPoint(); точка показывается только когда
// клик действительно примагнитится к вершине
function updateSnapIndicator(snap) {
    const sprite = getSnapIndicator();
    if (!sprite) return;

    if (!snap || !snap.snapped) {
        sprite.visible = false;
        return;
    }

    sprite.position.copy(snap.point);
    sprite.visible = true;
}

function hideSnapIndicator() {
    if (snapIndicator) snapIndicator.visible = false;
}

// Экранный размер точки привязки: не «распухает» при приближении камеры
function updateSnapIndicatorScale() {
    if (!snapIndicator || !snapIndicator.visible) return;

    const worldPerPixel = worldUnitsPerPixel(snapIndicator.position);
    if (!isFinite(worldPerPixel) || worldPerPixel <= 0) return;

    const size = worldPerPixel * SNAP_INDICATOR_PIXELS;
    snapIndicator.scale.set(size, size, 1);
}

function formatDistance(value) {
    if (value >= 100) return `${value.toFixed(1)} м`;
    if (value >= 10) return `${value.toFixed(2)} м`;
    return `${value.toFixed(3)} м`;
}

// ===== Чертёжные подписи (текст на канве → спрайт) =====
// Канва всегда развёрнута к камере, поэтому текст читается с любого ракурса.
// Светлый «ореол» вокруг тёмных букв — подпись видна и на тёмной модели,
// и на белом листе при экспорте в PDF, как в чертеже.

const LABEL_FONT_SIZE = 34;
const LABEL_FONT = `600 ${LABEL_FONT_SIZE}px Roboto, 'Segoe UI', system-ui, sans-serif`;
const LABEL_CANVAS_HEIGHT = 64;   // высота канвы подписи (CSS-пиксели)
const LABEL_DPR = 2;              // фиксированная плотность — подпись остаётся резкой
const LABEL_PADDING = 12;
const LABEL_HALO = 'rgba(248, 250, 252, 0.92)';
const LABEL_HALO_WIDTH = 7;
const LABEL_TEXT_COLOR = '#0f172a';

function createLabelTexture(canvas) {
    const texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    return texture;
}

// Текстура подписи живёт ровно под текущий размер канвы: three.js с r152
// выделяет текстуре неизменяемую память (texStorage2D), поэтому при смене
// размера канвы аплоад пишет только пересекающуюся область — от прошлого,
// более длинного текста оставался видимый «хвост». Смена размера — единственный
// случай, когда текстуру создаём заново.
function syncLabelTexture(label, pixelWidth, pixelHeight) {
    if (label.texture && label.pixelWidth === pixelWidth && label.pixelHeight === pixelHeight) {
        label.texture.needsUpdate = true;
        return;
    }

    if (label.texture) label.texture.dispose();

    label.texture = createLabelTexture(label.canvas);
    label.pixelWidth = pixelWidth;
    label.pixelHeight = pixelHeight;

    const material = label.sprite.material;
    material.map = label.texture;
    material.needsUpdate = true;
}

function createTextLabel(text) {
    const canvas = document.createElement('canvas');
    canvas.width = LABEL_CANVAS_HEIGHT * LABEL_DPR;
    canvas.height = LABEL_CANVAS_HEIGHT * LABEL_DPR;

    const material = new THREE.SpriteMaterial({
        transparent: true,
        depthTest: false,
        depthWrite: false
    });

    const sprite = new THREE.Sprite(material);
    sprite.renderOrder = 20;

    const label = {
        sprite,
        canvas,
        ctx: canvas.getContext('2d'),
        texture: null,
        pixelWidth: 0,      // размер канвы, под который создана текстура
        pixelHeight: 0,
        text: null,     // текущий текст: перерисовываем только при изменении
        aspect: 1
    };

    setLabelText(label, text);
    return label;
}

// Перерисовывает канву подписи под новый текст (ширина канвы — по тексту).
// color — цвет букв: выбранная аннотация подсвечивается красным.
function setLabelText(label, text, color) {
    if (!label) return;

    const value = String(text == null ? '' : text);
    const nextColor = color || label.color || LABEL_TEXT_COLOR;
    if (label.text === value && label.color === nextColor) return;
    label.text = value;
    label.color = nextColor;

    const ctx = label.ctx;
    ctx.font = LABEL_FONT;

    const width = Math.max(
        Math.ceil(ctx.measureText(value).width) + LABEL_PADDING * 2,
        LABEL_CANVAS_HEIGHT
    );

    const pixelWidth = width * LABEL_DPR;
    const pixelHeight = LABEL_CANVAS_HEIGHT * LABEL_DPR;

    label.canvas.width = pixelWidth;
    label.canvas.height = pixelHeight;

    // После смены размера канвы контекст сбрасывается — настраиваем заново
    ctx.setTransform(LABEL_DPR, 0, 0, LABEL_DPR, 0, 0);
    ctx.clearRect(0, 0, width, LABEL_CANVAS_HEIGHT);
    ctx.font = LABEL_FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    // Обводка-«ореол»: светлая подложка вокруг тёмных букв
    ctx.lineWidth = LABEL_HALO_WIDTH;
    ctx.strokeStyle = LABEL_HALO;
    ctx.strokeText(value, width / 2, LABEL_CANVAS_HEIGHT / 2 + 1);

    ctx.fillStyle = nextColor;
    ctx.fillText(value, width / 2, LABEL_CANVAS_HEIGHT / 2 + 1);

    label.aspect = width / LABEL_CANVAS_HEIGHT;
    label.sprite.userData.aspect = label.aspect;
    syncLabelTexture(label, pixelWidth, pixelHeight);
}

// Экранные оси камеры в мировых координатах. Нужны, чтобы засечки размеров,
// полки выносок и подписи жили в «плоскости чертежа», а не в 3D-объёме.
function getScreenUp(target = new THREE.Vector3()) {
    return target.set(0, 1, 0).applyQuaternion(camera.quaternion);
}

function getScreenRight(target = new THREE.Vector3()) {
    return target.set(1, 0, 0).applyQuaternion(camera.quaternion);
}

// Материал чертёжных линий: "hairline" (1 px), без учёта глубины — размеры и
// выноски видны сквозь модель, как аннотации в CAD.
function createDraftMaterial(opacity = 1) {
    return new THREE.LineBasicMaterial({
        color: MEASURE_COLOR,
        transparent: opacity < 1,
        opacity,
        depthTest: false,
        depthWrite: false,
        toneMapped: false
    });
}

// Временные векторы для пересчёта геометрии аннотаций (без аллокаций в кадре)
const _measureMid = new THREE.Vector3();
const _measureDir = new THREE.Vector3();
const _measureSide = new THREE.Vector3();
const _measureViewDir = new THREE.Vector3();
const _measureUp = new THREE.Vector3();
const _measureRight = new THREE.Vector3();
const _measureNdc = new THREE.Vector3();
const _measurePlaneNormal = new THREE.Vector3();
const _measurePlanePoint = new THREE.Vector3();
const _measurePlane = new THREE.Plane();

function disposeObject3D(root) {
    if (!root) return;
    root.traverse((obj) => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
            const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
            materials.forEach((material) => {
                if (!material) return;
                if (material.map) material.map.dispose();
                material.dispose();
            });
        }
    });
}

function disposeGroupChildren(group) {
    if (!group) return;
    for (let i = group.children.length - 1; i >= 0; i--) {
        const child = group.children[i];
        disposeObject3D(child);
        group.remove(child);
    }
}

// Один размер чертёжного вида: тонкая линия A→B, засечки под 45° на концах
// и текст над серединой. Плоская геометрия (THREE.Line) вместо 3D-цилиндра —
// на экране и в PDF размер выглядит как в чертеже.
function createDimensionObject(a, b, mesh) {
    const group = new THREE.Group();

    group.userData = {
        isDimension: true,
        a: a.clone(),
        b: b.clone(),
        mesh: mesh || null      // к какому элементу привязан размер (для изоляции)
    };

    // Размерная линия: 2 вершины, пересчитываются в updateDimensionGeometry
    const lineGeometry = new THREE.BufferGeometry();
    lineGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
    const line = new THREE.Line(lineGeometry, createDraftMaterial());
    line.frustumCulled = false;
    line.renderOrder = 12;
    group.add(line);
    group.userData.line = line;

    // Засечки: два независимых штриха (LineSegments — 4 вершины)
    const tickGeometry = new THREE.BufferGeometry();
    tickGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3));
    const ticks = new THREE.LineSegments(tickGeometry, createDraftMaterial());
    ticks.frustumCulled = false;
    ticks.renderOrder = 13;
    group.add(ticks);
    group.userData.ticks = ticks;

    // Подпись с расстоянием — над серединой размерной линии
    const label = createTextLabel(formatDistance(a.distanceTo(b)));
    group.add(label.sprite);
    group.userData.label = label;

    updateDimensionGeometry(group);
    return group;
}

// Пересчёт плоской геометрии размера под текущую камеру (каждый кадр)
function updateDimensionGeometry(group) {
    const data = group && group.userData;
    if (!data || !data.isDimension || !camera) return;

    const a = data.a;
    const b = data.b;
    const distance = a.distanceTo(b);

    // Линия
    const linePosition = data.line.geometry.attributes.position;
    linePosition.setXYZ(0, a.x, a.y, a.z);
    linePosition.setXYZ(1, b.x, b.y, b.z);
    linePosition.needsUpdate = true;

    // Текст: расстояние округляем так же, как при создании размера
    setLabelText(data.label, formatDistance(distance));

    const valid = isFinite(distance) && distance > 1e-6;
    data.ticks.visible = valid;
    data.label.sprite.visible = valid;
    if (!valid) return;

    const mid = _measureMid.copy(a).add(b).multiplyScalar(0.5);
    const direction = _measureDir.subVectors(b, a).normalize();
    const worldPerPixel = worldUnitsPerPixel(mid) || 0;

    // Вторая ось чертежа: перпендикуляр к линии в плоскости экрана.
    // Если смотрим точно вдоль линии — берём экранную вертикаль.
    const viewDir = _measureViewDir.copy(camera.position).sub(mid).normalize();
    const side = _measureSide.crossVectors(direction, viewDir);
    if (side.lengthSq() < 1e-10) side.crossVectors(direction, getScreenUp(_measureUp));
    side.normalize();

    // Засечка — штрих под 45° к линии длиной ровно MEASURE_TICK_PIXELS пикселей
    const half = (MEASURE_TICK_PIXELS / (2 * Math.SQRT2)) * worldPerPixel;
    const tickPosition = data.ticks.geometry.attributes.position;

    [a, b].forEach((point, index) => {
        const base = index * 2;
        // штрих идёт из (-dir + side) в (+dir - side) — это и есть 45°
        tickPosition.setXYZ(
            base,
            point.x + (-direction.x + side.x) * half,
            point.y + (-direction.y + side.y) * half,
            point.z + (-direction.z + side.z) * half
        );
        tickPosition.setXYZ(
            base + 1,
            point.x + (direction.x - side.x) * half,
            point.y + (direction.y - side.y) * half,
            point.z + (direction.z - side.z) * half
        );
    });
    tickPosition.needsUpdate = true;

    // Подпись постоянного экранного размера, с зазором над линией
    const labelHeight = getScreenWorldHeight() * MEASURE_LABEL_SCALE;
    const gap = worldPerPixel * MEASURE_LABEL_GAP_PIXELS;
    data.label.sprite.scale.set(labelHeight * data.label.aspect, labelHeight, 1);
    data.label.sprite.position
        .copy(mid)
        .addScaledVector(getScreenUp(_measureUp), labelHeight / 2 + gap);
}

// Первый клик: запоминаем точку А и готовим «резиновый» размер до курсора
function startPendingMeasurement(point, mesh) {
    cancelPendingMeasurement();

    measureState.pendingPoint = point.clone();
    measureState.pendingMesh = mesh || null;

    const group = createDimensionObject(point, point, mesh);
    group.userData.preview = true;
    measureState.previewGroup = group;
    measureGroup.add(group);

    updateToolHint();
    updateMeasureClearButton();
}

// Живое обновление превью при движении курсора
function updateMeasurePreview(point) {
    const group = measureState.previewGroup;
    if (!group || !measureState.pendingPoint || !point) return;

    group.userData.b.copy(point);
    updateDimensionGeometry(group);
}

function cancelPendingMeasurement() {
    measureState.pendingPoint = null;
    measureState.pendingMesh = null;

    if (measureState.previewGroup) {
        measureGroup.remove(measureState.previewGroup);
        disposeObject3D(measureState.previewGroup);
        measureState.previewGroup = null;
    }

    updateToolHint();
    updateMeasureClearButton();
}

// Клик в режиме линейки: первая точка → А, вторая → готовый размер.
// Обе точки проходят через привязку к ближайшей вершине грани (если курсор
// был достаточно близко к ней), поэтому размер цепляется за реальные углы модели.
function handleMeasureClick() {
    const hit = findVisibleHit();
    if (!hit) return;

    const snap = resolveSnapPoint(hit);
    if (!snap) return;

    const point = snap.point.clone();
    // Точку-подсказку прячем сразу после клика: на её месте будет засечка
    // размера, а при следующем движении мыши она появится снова
    hideSnapIndicator();

    if (!measureState.pendingPoint) {
        startPendingMeasurement(point, hit.object);
        return;
    }

    const a = measureState.pendingPoint.clone();
    const ownerMesh = measureState.pendingMesh;
    cancelPendingMeasurement();

    if (a.distanceTo(point) < 1e-6) return;
    addMeasurement(a, point, ownerMesh);
}

function addMeasurement(a, b, mesh) {
    const group = createDimensionObject(a, b, mesh);
    group.userData.createdAt = performance.now();
    measureGroup.add(group);
    updateAnnotationVisibility();
    updateMeasureClearButton();
}
// ==================== Инструмент «Выноска» (СПДС) ====================
// Выноска состоит из линии от точки на элементе, горизонтальной полки и
// текста над полкой. Текст вводится один раз — после второго клика.

function createCalloutObject(anchor, shelf, text, mesh) {
    const group = new THREE.Group();

    group.userData = {
        isCallout: true,
        a: anchor.clone(),
        b: shelf.clone(),
        // Конец полки: нужен и для отрисовки, и для попадания кликом
        shelfEnd: new THREE.Vector3(),
        mesh: mesh || null,
        text: String(text == null ? '' : text)
    };

    // Линия выноски: привязка → полка → конец полки (3 вершины)
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    const line = new THREE.Line(geometry, createDraftMaterial());
    line.frustumCulled = false;
    line.renderOrder = 13;
    group.add(line);
    group.userData.line = line;

    // Точка привязки на элементе — «точка» выноски, как в СПДС
    const dotGeometry = new THREE.BufferGeometry();
    dotGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3));
    const dot = new THREE.Points(dotGeometry, new THREE.PointsMaterial({
        color: MEASURE_COLOR,
        size: 5,
        sizeAttenuation: false,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        toneMapped: false
    }));
    dot.frustumCulled = false;
    dot.renderOrder = 14;
    group.add(dot);
    group.userData.dot = dot;

    const label = createTextLabel(group.userData.text);
    group.add(label.sprite);
    group.userData.label = label;

    updateCalloutGeometry(group);
    return group;
}

function cancelPendingCallout() {
    calloutState.anchor = null;
    calloutState.anchorMesh = null;

    if (calloutState.previewGroup) {
        calloutGroup.remove(calloutState.previewGroup);
        disposeObject3D(calloutState.previewGroup);
        calloutState.previewGroup = null;
    }

    updateToolHint();
    updateMeasureClearButton();
}


// Пересчёт геометрии выноски: полка горизонтальна на экране и равна по длине
// тексту, текст — строго над полкой. У правого края полка разворачивается.
function updateCalloutGeometry(group) {
    const data = group && group.userData;
    if (!data || !data.isCallout || !camera) return;

    const anchor = data.a;
    const shelfPoint = data.b;

    const worldPerPixel = worldUnitsPerPixel(shelfPoint) || 0;
    const labelHeight = getScreenWorldHeight() * MEASURE_LABEL_SCALE;
    const right = getScreenRight(_measureRight);
    const up = getScreenUp(_measureUp);

    // Длина полки = ширине подписи (но не меньше 24 px, чтобы было видно)
    const shelfLength = Math.max(labelHeight * data.label.aspect, worldPerPixel * 24);

    // Полка уходит от элемента вправо; у правого края экрана — влево,
    // чтобы выноска не обрезалась краем вьюпорта
    _measureNdc.copy(shelfPoint).project(camera);
    const dir = _measureNdc.x > 0.35 ? -1 : 1;

    if (!data.shelfEnd) data.shelfEnd = new THREE.Vector3();
    const shelfEnd = data.shelfEnd
        .copy(shelfPoint)
        .addScaledVector(right, shelfLength * dir);

    const position = data.line.geometry.attributes.position;
    position.setXYZ(0, anchor.x, anchor.y, anchor.z);
    position.setXYZ(1, shelfPoint.x, shelfPoint.y, shelfPoint.z);
    position.setXYZ(2, shelfEnd.x, shelfEnd.y, shelfEnd.z);
    position.needsUpdate = true;

    const dotPosition = data.dot.geometry.attributes.position;
    dotPosition.setXYZ(0, anchor.x, anchor.y, anchor.z);
    dotPosition.needsUpdate = true;

    setLabelText(data.label, data.text);

    // Подпись — над серединой полки; пустой текст превью не показываем
    data.label.sprite.visible = !!data.label.text;
    data.label.sprite.scale.set(labelHeight * data.label.aspect, labelHeight, 1);
    data.label.sprite.position
        .copy(shelfPoint)
        .addScaledVector(right, shelfLength * dir * 0.5)
        .addScaledVector(up, labelHeight / 2 + worldPerPixel * CALLOUT_GAP_PIXELS);
}

function updateMeasureClearButton() {
    const count = measureGroup.children.length + calloutGroup.children.length;

    const btn = document.getElementById('measure-clear');
    if (btn) {
        btn.disabled = count === 0;
        btn.title = count > 0 ? 'Очистить размеры и выноски' : 'Размеров и выносок пока нет';
    }

    const deleteBtn = document.getElementById('annotation-delete');
    if (deleteBtn) {
        deleteBtn.disabled = count === 0;
        deleteBtn.title = selectedAnnotation
            ? 'Удалить выбранную аннотацию (Delete)'
            : 'Удалить последнюю аннотацию (Delete)';
    }
}

// Точка полки: на поверхности модели (если попали) либо на плоскости чертежа,
// проходящей через точку привязки, — тогда полка остаётся под курсором.
function getCalloutShelfPoint(anchor, snap) {
    if (snap && snap.point) return snap.point.clone();
    if (!anchor || !raycaster || !camera) return null;

    _measurePlaneNormal.set(0, 0, -1).applyQuaternion(camera.quaternion);
    _measurePlane.setFromNormalAndCoplanarPoint(_measurePlaneNormal, anchor);

    const point = new THREE.Vector3();
    return raycaster.ray.intersectPlane(_measurePlane, point) ? point : null;
}

// Клик в режиме выноски: первый — точка привязки, второй — полка, затем
// модальное окно с текстом (вместо браузерного prompt).
async function handleCalloutClick() {
    // Пока открыто окно ввода, повторные клики игнорируем
    if (calloutState.awaitingText) return;

    const model = currentModel;
    const hit = findVisibleHit();
    const snap = hit ? resolveSnapPoint(hit) : null;

    // Первый клик — точка привязки на элементе
    if (!calloutState.anchor) {
        if (!snap || !hit) return;

        calloutState.anchor = snap.point.clone();
        calloutState.anchorMesh = hit.object;
        hideSnapIndicator();

        const preview = createCalloutObject(calloutState.anchor, calloutState.anchor, '', hit.object);
        preview.userData.preview = true;
        calloutState.previewGroup = preview;
        calloutGroup.add(preview);

        updateToolHint();
        updateMeasureClearButton();
        return;
    }

    // Второй клик — место полки и текст выноски
    const shelf = getCalloutShelfPoint(calloutState.anchor, snap);
    if (!shelf) return;

    calloutState.awaitingText = true;
    const text = await openTextModal({
        title: 'Новая выноска',
        placeholder: 'Например: Плита перекрытия ПК-1'
    });
    calloutState.awaitingText = false;

    // Модель успели перезагрузить, пока было открыто окно
    if (currentModel !== model) return;

    // «Отмена» — создание выноски отменяется (превью убираем)
    if (!text) {
        cancelPendingCallout();
        return;
    }

    const anchor = calloutState.anchor.clone();
    const ownerMesh = calloutState.anchorMesh;
    cancelPendingCallout();
    addCallout(anchor, shelf, text, ownerMesh);
}

function addCallout(anchor, shelf, text, mesh) {
    const group = createCalloutObject(anchor, shelf, text, mesh);
    group.userData.createdAt = performance.now();
    calloutGroup.add(group);
    updateAnnotationVisibility();
    updateMeasureClearButton();
}

// Живое обновление превью выноски при движении курсора
function updateCalloutPreview(shelf) {
    const group = calloutState.previewGroup;
    if (!group || !shelf) return;

    group.userData.b.copy(shelf);
    updateCalloutGeometry(group);
}

// Аннотации (размеры и выноски) прячутся вместе с элементом, к которому
// привязаны: в режиме изоляции линии не должны «висеть в воздухе».
function updateAnnotationVisibility() {
    [measureGroup, calloutGroup].forEach((group) => {
        group.children.forEach((child) => {
            const owner = child.userData ? child.userData.mesh : null;
            child.visible = !isolatedMesh || owner === isolatedMesh;
        });
    });
}

// Очистка всех размеров и выносок. showToast = false — при загрузке модели
function clearMeasurements(showToast = true) {
    const removed = measureGroup.children.length + calloutGroup.children.length;

    // Подсветку снимаем до dispose, иначе останется ссылка на удалённый объект
    selectedAnnotation = null;

    cancelPendingMeasurement();
    cancelPendingCallout();

    disposeGroupChildren(measureGroup);
    disposeGroupChildren(calloutGroup);

    updateMeasureClearButton();

    if (showToast && removed > 0) showNotification('Размеры и выноски очищены', 'info');
}

// Мировые единицы на полную высоту вьюпорта — для постоянного размера подписей
function getScreenWorldHeight() {
    if (!camera) return 1;

    if (camera.isOrthographicCamera) {
        return (camera.top - camera.bottom) / (camera.zoom || 1);
    }

    const target = controls ? controls.target : new THREE.Vector3();
    const distance = Math.max(camera.position.distanceTo(target), 1e-4);
    return 2 * distance * Math.tan((camera.fov * Math.PI) / 360);
}

// Вызывается каждый кадр: подписи не «уменьшаются» при отдалении камеры,
// а засечки размеров и полки выносок перестраиваются в плоскости экрана
function updateAnnotationLayout() {
    if (!camera) return;

    measureGroup.children.forEach((child) => {
        if (child.userData && child.userData.isDimension) updateDimensionGeometry(child);
    });

    calloutGroup.children.forEach((child) => {
        if (child.userData && child.userData.isCallout) updateCalloutGeometry(child);
    });
}

// ==================== Выбор, правка и удаление аннотаций ====================
// Попадание по тонким линиям считаем в пикселях экрана: так порог одинаков
// для любого масштаба модели и не зависит от положения камеры.

const CALLOUT_DOT_PICK_RADIUS = 5;
const _pickProjected = new THREE.Vector3();

function projectWorldToScreen(point, width, height) {
    _pickProjected.copy(point).project(camera);
    return {
        x: (_pickProjected.x * 0.5 + 0.5) * width,
        y: (-_pickProjected.y * 0.5 + 0.5) * height,
        depth: _pickProjected.z
    };
}

function distanceToSegment2D(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    let t = lengthSq > 0 ? ((px - ax) * dx + (py - ay) * dy) / lengthSq : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

// 0 — клик внутри рамки подписи, Infinity — мимо
function getLabelHitDistance(label, px, py, width, height) {
    if (!label || !label.sprite || !label.sprite.visible || !label.text) return Infinity;

    const position = projectWorldToScreen(label.sprite.position, width, height);
    if (position.depth > 1) return Infinity;

    const labelHeight = MEASURE_LABEL_SCALE * height;
    const labelWidth = labelHeight * (label.aspect || 1);

    if (Math.abs(px - position.x) <= labelWidth / 2 && Math.abs(py - position.y) <= labelHeight / 2) {
        return 0;
    }
    return Infinity;
}

// Ближайшая готовая аннотация под курсором; null — клик мимо
function pickAnnotation(event) {
    if (!renderer || !camera || !currentModel || !event) return null;

    const rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;

    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    const width = rect.width;
    const height = rect.height;

    let best = null;
    let bestDistance = Infinity;

    const consider = (child, distance) => {
        if (!isFinite(distance) || distance > ANNOTATION_PICK_PIXELS) return;
        if (distance < bestDistance) {
            bestDistance = distance;
            best = child;
        }
    };

    [measureGroup, calloutGroup].forEach((group) => {
        group.children.forEach((child) => {
            const data = child.userData || {};
            if (data.preview || !child.visible) return;

            let distance = Infinity;

            if (data.isDimension && data.a && data.b) {
                const a = projectWorldToScreen(data.a, width, height);
                const b = projectWorldToScreen(data.b, width, height);
                if (a.depth > 1 || b.depth > 1) return;

                distance = Math.min(
                    distanceToSegment2D(px, py, a.x, a.y, b.x, b.y),
                    getLabelHitDistance(data.label, px, py, width, height)
                );
            } else if (data.isCallout && data.a && data.b) {
                const a = projectWorldToScreen(data.a, width, height);
                const b = projectWorldToScreen(data.b, width, height);
                if (a.depth > 1 || b.depth > 1) return;

                distance = distanceToSegment2D(px, py, a.x, a.y, b.x, b.y);

                if (data.shelfEnd) {
                    const end = projectWorldToScreen(data.shelfEnd, width, height);
                    if (end.depth <= 1) {
                        distance = Math.min(distance, distanceToSegment2D(px, py, b.x, b.y, end.x, end.y));
                    }
                }

                // Точка привязки — удобная «ручка» выноски
                const dotDistance = Math.hypot(px - a.x, py - a.y);
                distance = Math.min(distance, Math.max(0, dotDistance - CALLOUT_DOT_PICK_RADIUS));
                distance = Math.min(distance, getLabelHitDistance(data.label, px, py, width, height));
            } else {
                return;
            }

            consider(child, distance);
        });
    });

    return best;
}

// Линии и точка выноски — красные, текст — тёмно-красный
function applyAnnotationHighlight(group, active) {
    if (!group) return;

    group.traverse((obj) => {
        const material = obj.material;
        if (!material || !material.color) return;
        if (obj.isLine || obj.isLineSegments || obj.isPoints) {
            material.color.set(active ? ANNOTATION_SELECT_COLOR : MEASURE_COLOR);
        }
    });

    const label = group.userData && group.userData.label;
    if (label) setLabelText(label, label.text, active ? ANNOTATION_SELECT_TEXT : LABEL_TEXT_COLOR);
}

function selectAnnotation(group) {
    if (!group) return;

    if (selectedAnnotation === group) {
        updateMeasureClearButton();
        return;
    }

    clearAnnotationSelection();
    selectedAnnotation = group;
    applyAnnotationHighlight(group, true);
    updateMeasureClearButton();
}

function clearAnnotationSelection() {
    if (!selectedAnnotation) return;
    applyAnnotationHighlight(selectedAnnotation, false);
    selectedAnnotation = null;
    updateMeasureClearButton();
}

// Удаление с корректной очисткой памяти: геометрии, материалы и текстуры
function removeAnnotation(group) {
    const parent = group && group.parent;
    if (!parent) return false;

    if (selectedAnnotation === group) selectedAnnotation = null;

    parent.remove(group);
    disposeObject3D(group);
    updateMeasureClearButton();
    return true;
}

// Delete/Backspace и кнопка «Удалить»: сначала выбранная аннотация,
// если ничего не выбрано — последняя созданная.
function deleteSelectedAnnotation() {
    const target = selectedAnnotation || getLastCreatedAnnotation();
    if (!target) {
        showNotification('Нет размеров и выносок для удаления', 'info');
        return false;
    }

    const isCallout = !!(target.userData && target.userData.isCallout);
    removeAnnotation(target);
    showNotification(isCallout ? 'Выноска удалена' : 'Размер удалён', 'info');
    return true;
}

function getLastCreatedAnnotation() {
    const all = measureGroup.children
        .concat(calloutGroup.children)
        .filter((child) => child.userData && !child.userData.preview);

    if (!all.length) return null;

    return all.reduce((latest, child) => {
        const time = child.userData.createdAt || 0;
        return time >= (latest.userData.createdAt || 0) ? child : latest;
    });
}

// Двойной клик по выноске — правка её текста в том же модальном окне
async function editCalloutText(group) {
    if (!group || !group.userData || !group.userData.isCallout) return;
    if (group.userData.preview) return;

    const text = await openTextModal({
        title: 'Редактирование выноски',
        value: group.userData.text || ''
    });
    if (!text) return;

    group.userData.text = text;
    setLabelText(group.userData.label, text);
    updateCalloutGeometry(group);
    showNotification('Текст выноски обновлён', 'success');
}

function onCanvasDoubleClick(event) {
    if (!currentModel) return;
    // Двойной клик в режимах инструментов — это два клика инструмента
    if (measureState.active || calloutState.active) return;
    if (isModalOpen()) return;

    const annotation = pickAnnotation(event);
    if (!annotation || !annotation.userData || !annotation.userData.isCallout) return;

    event.preventDefault();
    selectAnnotation(annotation);
    editCalloutText(annotation);
}

// ==================== Плоскость сечения (Clipping Plane) ====================

function setSectionPanelVisible(visible) {
    const panel = document.getElementById('section-panel');
    if (!panel) return;
    panel.style.display = visible ? 'flex' : 'none';
    if (!visible) setSectionEnabled(false);
}

// Габарит модели в её ЛОКАЛЬНЫХ координатах (IFC: X — ширина,
// Y — длина, Z — высота). Мировой box переводим обратной матрицей модели.
function getLocalModelBox() {
    if (!currentModel) return null;

    currentModel.updateMatrixWorld(true);
    const worldBox = new THREE.Box3().setFromObject(currentModel);
    if (worldBox.isEmpty()) return null;

    const inverse = new THREE.Matrix4().copy(currentModel.matrixWorld).invert();
    return worldBox.applyMatrix4(inverse);
}

// Пересчёт min/max ползунка под текущую ось
function updateSectionBounds() {
    const slider = document.getElementById('section-slider');
    const box = getLocalModelBox();

    if (!box) {
        sectionState.position = 0;
        if (slider) {
            slider.min = '0';
            slider.max = '1';
            slider.step = '0.001';
            slider.value = '1';
        }
        updateSectionValueLabel();
        return;
    }

    const axis = sectionState.axis;
    const min = box.min[axis];
    const max = box.max[axis];

    // По умолчанию срез стоит в крайнем положении — модель видна целиком
    sectionState.position = max;

    if (slider) {
        slider.min = String(min);
        slider.max = String(max);
        slider.step = String(Math.max((max - min) / 1000, 0.001));
        slider.value = String(max);
    }

    updateSectionPlane();
    updateSectionValueLabel();
}

// Пересчёт плоскости: сначала в локальных координатах модели, затем в мировые
function updateSectionPlane() {
    if (!currentModel) return;

    const direction = SECTION_AXES[sectionState.axis].dir;

    // Отсекаем всё, что ВЫШЕ плоскости по выбранной оси:
    // n = -axis, c = position  →  n·p + c < 0 при p_axis > position
    sectionPlaneLocal.normal.copy(direction).negate();
    sectionPlaneLocal.constant = sectionState.position;

    currentModel.updateMatrixWorld(true);
    sectionPlaneWorld.copy(sectionPlaneLocal).applyMatrix4(currentModel.matrixWorld);

    // Срез переехал — переставляем плоскость-заливку
    updateSectionCapTransform();
}

// Плоскости назначаются материалам: three.js читает их каждый кадр,
// поэтому двигать ползунок можно без перекомпиляции шейдеров
function applyClippingPlanes(planes) {
    if (!currentModel) return;

    const materials = new Set();
    currentModel.traverse((obj) => {
        if (!obj.isMesh || !obj.material) return;
        if (Array.isArray(obj.material)) {
            obj.material.forEach((material) => { if (material) materials.add(material); });
        } else {
            materials.add(obj.material);
        }
    });

    // Материал подсветки живёт вне модели — его тоже нужно резать
    materials.add(highlightMaterial);

    // Материалы, временно снятые с мешей для подсветки, тоже держим в курсе,
    // иначе после снятия выделения элемент «выпадал» бы из сечения
    originalMaterials.forEach((material) => {
        if (material) materials.add(material);
    });

    materials.forEach((material) => {
        material.clippingPlanes = planes;
        material.clipShadows = true;
        // Меняется количество плоскостей — нужна перекомпиляция шейдера
        material.needsUpdate = true;
    });
}

function setSectionEnabled(enabled) {
    const on = !!enabled && !!currentModel;
    sectionState.enabled = on;

    const checkbox = document.getElementById('section-enabled');
    if (checkbox) checkbox.checked = on;

    if (on) updateSectionPlane();
    // Плоскость-заливка показывается/прячется вместе с сечением
    updateSectionCapTransform();
    applyClippingPlanes(on ? [sectionPlaneWorld] : null);

    document.body.classList.toggle('section-on', on);
    updateSectionValueLabel();
}

function toggleSection(enabled) {
    setSectionEnabled(enabled);
}

function setSectionAxis(axis) {
    if (!SECTION_AXES[axis] || axis === sectionState.axis) return;

    sectionState.axis = axis;
    const select = document.getElementById('section-axis');
    if (select) select.value = axis;

    // Новая ось — новые границы, срез снова в крайнем положении
    updateSectionBounds();
}

function setSectionPosition(value) {
    const position = Number(value);
    if (!isFinite(position)) return;

    sectionState.position = position;
    updateSectionPlane();
    updateSectionValueLabel();

    // Движение ползунка само включает сечение
    if (!sectionState.enabled) setSectionEnabled(true);
}

function updateSectionValueLabel() {
    const el = document.getElementById('section-value');
    if (!el) return;

    if (!currentModel) {
        el.textContent = 'Модель не загружена';
        return;
    }

    const axis = SECTION_AXES[sectionState.axis];
    el.textContent = `${axis.label}: ${sectionState.position.toFixed(2)} м`;
}

// Полный сброс сечения под новую модель
function resetSection() {
    sectionState.axis = 'z';
    sectionState.enabled = false;

    const checkbox = document.getElementById('section-enabled');
    if (checkbox) checkbox.checked = false;

    const select = document.getElementById('section-axis');
    if (select) select.value = 'z';

    updateSectionBounds();
    setSectionEnabled(false);
}

// ==================== Заливка среза (Section Capping, stencil) ====================
// Логика та же, что в официальном примере three.js webgl_clipping_stencil:
// задние грани модели увеличивают счётчик в буфере трафарета, передние —
// уменьшают. Там, где после отсечения плоскости значение != 0, находится
// «тело» модели — именно эти пиксели закрашивает плоскость-заливка.
//
// Меши модели НЕ дублируются: два дополнительных прохода рендера идут через
// scene.overrideMaterial (см. renderFrame), поэтому платим только лишними
// draw calls, без копирования геометрии и материалов IFC.

// Цвет заливки — ярко-оранжевый, как срез в Revit/AutoCAD
const SECTION_CAP_COLOR = 0xf97316;
// Локальная нормаль PlaneGeometry — по ней разворачиваем заливку
const SECTION_CAP_NORMAL = new THREE.Vector3(0, 0, 1);

let sectionCapScene = null;
let sectionCapMesh = null;
// Есть ли в WebGL-контексте буфер трафарета (без него заливка невозможна)
let sectionCapSupported = false;

// Материал заливки: цвет пишется только там, где трафарет != 0
const sectionCapMaterial = new THREE.MeshBasicMaterial({
    color: SECTION_CAP_COLOR,
    side: THREE.DoubleSide,
    stencilWrite: true,
    stencilRef: 0,
    stencilFunc: THREE.NotEqualStencilFunc,
    stencilFail: THREE.ReplaceStencilOp,
    stencilZFail: THREE.ReplaceStencilOp,
    stencilZPass: THREE.ReplaceStencilOp,
    // Плоскость лежит ровно на срезе — сдвигаем её на пиксель к камере,
    // иначе она мерцает (z-fighting) с обрезанными гранями
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1
});

// Материалы трафаретных проходов: цвет и глубина не пишутся, меняется только
// счётчик трафарета. Плоскость отсечения — та же, что у модели, поэтому в счёт
// идут только грани, оставшиеся после среза.
function createSectionStencilMaterial(side, operation) {
    const material = new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: false,
        depthTest: false,
        side,
        stencilWrite: true,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilFail: operation,
        stencilZFail: operation,
        stencilZPass: operation
    });
    material.clippingPlanes = [sectionPlaneWorld];
    return material;
}

const sectionStencilBackMaterial = createSectionStencilMaterial(THREE.BackSide, THREE.IncrementWrapStencilOp);
const sectionStencilFrontMaterial = createSectionStencilMaterial(THREE.FrontSide, THREE.DecrementWrapStencilOp);

// Размер плоскости-заливки кэшируем: ползунок двигается часто, а обход
// модели (Box3.setFromObject) на больших IFC стоит недешево.
let sectionCapModelRef = null;
let sectionCapSize = 0;

function getSectionCapSize() {
    if (!currentModel) {
        sectionCapModelRef = null;
        sectionCapSize = 0;
        return 0;
    }

    if (sectionCapModelRef === currentModel && sectionCapSize > 0) return sectionCapSize;

    const frame = getModelFrame();
    if (!frame) return 0;

    sectionCapModelRef = currentModel;
    // Квадрат со стороной 2·maxDim заведомо перекрывает любой срез модели
    sectionCapSize = Math.max(frame.maxDim * 2, 1);
    return sectionCapSize;
}

// Создаёт плоскость-заливку. Живёт в отдельной сцене, чтобы её можно было
// нарисовать одним лишним проходом (см. renderFrame).
function initSectionCap() {
    sectionCapScene = new THREE.Scene();
    sectionCapMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), sectionCapMaterial);
    // Матрица задаётся в мировых координатах — отсечение по фрустуму не нужно
    sectionCapMesh.frustumCulled = false;
    sectionCapMesh.visible = false;
    // После заливки трафарет больше не нужен — сразу чистим его
    sectionCapMesh.onAfterRender = (r) => r.clearStencil();
    sectionCapScene.add(sectionCapMesh);

    const attributes = renderer && renderer.getContext().getContextAttributes();
    sectionCapSupported = !!(attributes && attributes.stencil);
    if (!sectionCapSupported) {
        console.warn('[Section] Stencil buffer недоступен — заливка среза отключена');
    }
}

// Ставит плоскость-заливку на срез: позиция и поворот по нормали плоскости,
// размер — с запасом на габарит модели
function updateSectionCapTransform() {
    if (!sectionCapMesh) return;

    const size = getSectionCapSize();
    const normal = sectionPlaneWorld.normal;

    if (!size || normal.lengthSq() < 1e-12) {
        sectionCapMesh.visible = false;
        return;
    }

    // Точка, лежащая на плоскости отсечения, и поворот из +Z в нормаль
    sectionPlaneWorld.coplanarPoint(sectionCapMesh.position);
    sectionCapMesh.quaternion.setFromUnitVectors(SECTION_CAP_NORMAL, normal.clone().normalize());
    sectionCapMesh.scale.set(size, size, 1);

    sectionCapMesh.visible = sectionState.enabled && sectionCapSupported;
}

// Кадр: основная сцена, а при включённом сечении — ещё запись трафарета
// и заливка среза
function renderFrame() {
    if (!renderer || !scene || !camera) return;

    // autoClear выключен (нужен много­проходный рендер), поэтому буферы чистим
    // вручную: цвет, глубина и трафарет — иначе срез «плыл» бы между кадрами
    renderer.clear();

    renderer.render(scene, camera);

    if (!sectionState.enabled || !sectionCapMesh || !sectionCapMesh.visible) return;

    // Проходы записи трафарета. overrideMaterial применился бы и к линейке,
    // поэтому вспомогательные группы (и рёбра чертёжного стиля) прячем,
    // а затем возвращаем как было.
    //
    // Фон сцены, заданный цветом, three.js рисует с принудительной очисткой
    // буфера в каждом render() — а проходов у среза четыре, и второй съедал бы
    // уже нарисованный кадр. Фон к этому моменту готов, поэтому на время
    // проходов снимаем его и возвращаем в finally.
    const prevBackground = scene.background;
    const measureVisible = measureGroup.visible;
    const calloutVisible = calloutGroup.visible;
    const snapVisible = snapIndicatorGroup.visible;
    const edgesVisible = exportEdgeGroup.visible;
    const prevOverride = scene.overrideMaterial;

    scene.background = null;
    measureGroup.visible = false;
    calloutGroup.visible = false;
    snapIndicatorGroup.visible = false;
    exportEdgeGroup.visible = false;

    try {
        // Задние грани +1, передние −1 → внутри «тела» модели трафарет != 0
        scene.overrideMaterial = sectionStencilBackMaterial;
        renderer.render(scene, camera);

        scene.overrideMaterial = sectionStencilFrontMaterial;
        renderer.render(scene, camera);
    } finally {
        scene.background = prevBackground;
        scene.overrideMaterial = prevOverride || null;
        measureGroup.visible = measureVisible;
        calloutGroup.visible = calloutVisible;
        snapIndicatorGroup.visible = snapVisible;
        exportEdgeGroup.visible = edgesVisible;
    }

    // Заливка: рисуется только там, где трафарет != 0
    renderer.render(sectionCapScene, camera);
}

// ==================== Стиль «Чертёж» для PDF (Hidden Line) ====================
// Перед снимком кадра модель временно становится белой, а поверх мешей
// рисуются чёрные рёбра (EdgesGeometry). После снимка всё возвращается как
// было — вьювер продолжает работать в обычном цветном режиме.

const EXPORT_EDGE_ANGLE = 30;                  // порог «жёстких» рёбер, градусы
const EXPORT_EDGE_MAX_TRIANGLES = 150000;      // на одну геометрию — защита от зависаний
const EXPORT_EDGE_MAX_SEGMENTS = 1200000;      // общий бюджет сегментов за экспорт

function getGeometryTriangleCount(geometry) {
    if (!geometry) return 0;
    if (geometry.index) return geometry.index.count / 3;
    const position = geometry.attributes ? geometry.attributes.position : null;
    return position ? position.count / 3 : 0;
}

function createExportEdgeMaterial() {
    return new THREE.LineBasicMaterial({
        color: 0x000000,
        depthWrite: false,
        toneMapped: false,
        // Плоскость сечения должна резать и рёбра, как и саму модель
        clippingPlanes: sectionState.enabled ? [sectionPlaneWorld] : null
    });
}

// Возвращает снимок исходного состояния для restoreDrawingStyle().
function applyDrawingStyle() {
    if (!currentModel) return null;

    const state = { materials: [], edges: [], edgeMaterial: null, capColor: null };
    const seen = new Set();

    currentModel.updateMatrixWorld(true);

    // 1. Белая заливка: убираем текстуры, эмиссию и прозрачность
    currentModel.traverse((obj) => {
        if (!obj.isMesh || !obj.visible) return;

        const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
        materials.forEach((material) => {
            if (!material || seen.has(material)) return;
            seen.add(material);

            state.materials.push({
                material,
                color: material.color && material.color.isColor ? material.color.clone() : null,
                emissive: material.emissive && material.emissive.isColor ? material.emissive.clone() : null,
                map: material.map || null,
                emissiveMap: material.emissiveMap || null,
                transparent: material.transparent,
                opacity: material.opacity,
                alphaTest: material.alphaTest,
                polygonOffset: material.polygonOffset,
                polygonOffsetFactor: material.polygonOffsetFactor,
                polygonOffsetUnits: material.polygonOffsetUnits
            });

            if (material.color && material.color.isColor) material.color.set(0xffffff);
            if (material.emissive && material.emissive.isColor) material.emissive.set(0x000000);
            material.map = null;
            material.emissiveMap = null;
            material.transparent = false;
            material.opacity = 1;
            material.alphaTest = 0;
            // Грани чуть «отодвигаем», чтобы рёбра не мерцали с заливкой
            material.polygonOffset = true;
            material.polygonOffsetFactor = 1;
            material.polygonOffsetUnits = 1;
            material.needsUpdate = true;
        });
    });

    // Заливка среза в чертеже тоже белая (иначе на листе оранжевое пятно)
    if (sectionCapMaterial && sectionCapMaterial.color) {
        state.capColor = sectionCapMaterial.color.clone();
        sectionCapMaterial.color.set(0xffffff);
    }

    // 2. Чёрные рёбра поверх белых граней
    buildExportEdges(state);
    return state;
}

// Рёбра строятся по уникальным геометриям и переиспользуются между мешами.
// InstancedMesh пропускаем: у инстансов разные матрицы, общий EdgesGeometry
// без учёта инстансов дал бы неверные линии (заливка остаётся белой).
function buildExportEdges(state) {
    const edgeMaterial = createExportEdgeMaterial();
    state.edgeMaterial = edgeMaterial;

    const cache = new Map();
    let segmentsBudget = EXPORT_EDGE_MAX_SEGMENTS;

    currentModel.traverse((obj) => {
        if (!obj.isMesh || obj.isInstancedMesh || !obj.visible || !obj.geometry) return;
        if (segmentsBudget <= 0) return;

        const geometry = obj.geometry;
        let edgeGeometry = cache.get(geometry.uuid);

        if (edgeGeometry === undefined) {
            if (getGeometryTriangleCount(geometry) > EXPORT_EDGE_MAX_TRIANGLES) {
                edgeGeometry = null;
            } else {
                try {
                    edgeGeometry = new THREE.EdgesGeometry(geometry, EXPORT_EDGE_ANGLE);
                } catch (err) {
                    console.warn('[Export] Не удалось построить рёбра геометрии', err);
                    edgeGeometry = null;
                }
            }
            cache.set(geometry.uuid, edgeGeometry);
        }
        if (!edgeGeometry) return;

        const position = edgeGeometry.attributes ? edgeGeometry.attributes.position : null;
        const segments = position ? position.count / 2 : 0;
        if (segments > segmentsBudget) return;
        segmentsBudget -= segments;

        const edges = new THREE.LineSegments(edgeGeometry, edgeMaterial);
        // Рёбра живут в отдельной группе, поэтому берём мировую матрицу меша
        edges.matrixAutoUpdate = false;
        edges.matrix.copy(obj.matrixWorld);
        edges.matrixWorldNeedsUpdate = true;
        edges.renderOrder = 1;
        edges.frustumCulled = false;
        state.edges.push(edges);
        exportEdgeGroup.add(edges);
    });

    exportEdgeGroup.visible = true;
}

function restoreDrawingStyle(state) {
    if (!state) return;

    state.materials.forEach((snapshot) => {
        const material = snapshot.material;
        if (snapshot.color) material.color.copy(snapshot.color);
        if (snapshot.emissive) material.emissive.copy(snapshot.emissive);
        material.map = snapshot.map;
        material.emissiveMap = snapshot.emissiveMap;
        material.transparent = snapshot.transparent;
        material.opacity = snapshot.opacity;
        material.alphaTest = snapshot.alphaTest;
        material.polygonOffset = snapshot.polygonOffset;
        material.polygonOffsetFactor = snapshot.polygonOffsetFactor;
        material.polygonOffsetUnits = snapshot.polygonOffsetUnits;
        material.needsUpdate = true;
    });

    if (state.capColor && sectionCapMaterial) sectionCapMaterial.color.copy(state.capColor);

    // Геометрии рёбер общие для мешей с одинаковой геометрией — удаляем один раз
    const disposed = new Set();
    state.edges.forEach((edges) => {
        exportEdgeGroup.remove(edges);
        if (edges.geometry && !disposed.has(edges.geometry)) {
            disposed.add(edges.geometry);
            edges.geometry.dispose();
        }
    });

    if (state.edgeMaterial) state.edgeMaterial.dispose();
    exportEdgeGroup.visible = false;
}

// ==================== Экспорт чертежа в PDF ====================
// Лист А4 (альбомная ориентация): кадр 3D-сцены вместе с размерами и
// выносками + рамка по ГОСТ 2.301 и основная надпись по ГОСТ 2.104 (форма 1).
// Лист рисуется на canvas, кадр сцены подкладывается под него, файл пишет jsPDF.

const SHEET_MM = { width: 297, height: 210 };          // А4, альбомная
const SHEET_MARGIN_LEFT = 20;                          // рамка: отступ слева
const SHEET_MARGIN = 5;                                // рамка: остальные отступы
const TITLE_BLOCK_MM = { width: 185, height: 55 };      // основная надпись
const SHEET_DPI = 150;                                  // разрешение листа
const SHEET_FONT = "'Roboto', 'Segoe UI', Arial, sans-serif";
const SHEET_GAP_MM = 3;                                 // зазор лист ↔ вид

// Графы основной надписи. Значения по умолчанию подставляются в окно штампа,
// правки запоминаются в localStorage и используются в следующих экспортах.
const DRAWING_INFO_DEFAULT = {
    code: '',            // обозначение документа; пусто → имя файла модели
    name: '',            // наименование; пусто → имя файла модели
    developed: '',       // Разраб.
    checked: '',         // Пров.
    org: 'ТИМ-ДПК',      // организация
    scale: 'б/м',        // у 3D-вида масштаба нет
    sheet: '1',          // лист
    sheets: '1'          // листов
};

const DRAWING_INFO_STORAGE_KEY = 'clt-calc:drawing-info';

function loadDrawingInfo() {
    const info = { ...DRAWING_INFO_DEFAULT };
    try {
        const raw = window.localStorage.getItem(DRAWING_INFO_STORAGE_KEY);
        if (raw) {
            const saved = JSON.parse(raw);
            Object.keys(DRAWING_INFO_DEFAULT).forEach((key) => {
                if (saved && typeof saved[key] === 'string') info[key] = saved[key];
            });
        }
    } catch (err) {
        console.warn('[Export] Не удалось прочитать штамп из localStorage', err);
    }
    return info;
}

function saveDrawingInfo(info) {
    try {
        window.localStorage.setItem(DRAWING_INFO_STORAGE_KEY, JSON.stringify(info));
    } catch (err) {
        console.warn('[Export] Не удалось сохранить штамп в localStorage', err);
    }
}

// Подстановки по умолчанию: имя модели — самый ожидаемый вариант для
// наименования и обозначения, если пользователь ещё ничего не вводил.
function getDrawingInfoDefaults() {
    const info = loadDrawingInfo();
    const projectName = currentFileName ? currentFileName.replace(/\.[^.]+$/, '') : '';
    return {
        ...info,
        code: info.code || projectName,
        name: info.name || projectName
    };
}

// Окно штампа перед экспортом. Возвращает заполненные графы либо null.
function openDrawingInfoModal() {
    const defaults = getDrawingInfoDefaults();
    return openModal({
        title: 'Данные для штампа',
        confirmLabel: 'Экспортировать',
        layout: 'grid',
        fields: [
            { name: 'name', label: 'Наименование', value: defaults.name, placeholder: 'Например: Каркас здания, ось 3', width: 'full' },
            { name: 'code', label: 'Обозначение', value: defaults.code, placeholder: 'Шифр документа' },
            { name: 'org', label: 'Организация', value: defaults.org, placeholder: 'Название организации' },
            { name: 'developed', label: 'Разраб.', value: defaults.developed, placeholder: 'Фамилия' },
            { name: 'checked', label: 'Пров.', value: defaults.checked, placeholder: 'Фамилия' },
            { name: 'scale', label: 'Масштаб', value: defaults.scale, placeholder: 'б/м' },
            { name: 'sheet', label: 'Лист', value: defaults.sheet, placeholder: '1' },
            { name: 'sheets', label: 'Листов', value: defaults.sheets, placeholder: '1' }
        ],
        validate: (values) => (values.name ? null : 'Укажите наименование — оно идёт в основную надпись')
    });
}

function mmToPx(mm) {
    return (mm * SHEET_DPI) / 25.4;
}

// Прозрачный лист с рамкой и штампом: 3D-вид подкладывается под него
function createSheetCanvas() {
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(mmToPx(SHEET_MM.width));
    canvas.height = Math.round(mmToPx(SHEET_MM.height));
    return { canvas, ctx: canvas.getContext('2d') };
}

// Рамка чертежа по ГОСТ 2.301: слева 20 мм, сверху/справа/снизу по 5 мм
function drawSheetFrame(ctx) {
    const px = mmToPx(1);
    ctx.save();
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = Math.max(0.7 * px, 1);   // основная линия
    ctx.strokeRect(
        SHEET_MARGIN_LEFT * px,
        SHEET_MARGIN * px,
        (SHEET_MM.width - SHEET_MARGIN_LEFT - SHEET_MARGIN) * px,
        (SHEET_MM.height - SHEET_MARGIN * 2) * px
    );
    ctx.restore();
}

function drawSheetText(ctx, text, x, y, sizeMm, options = {}) {
    const px = mmToPx(1);
    ctx.save();
    ctx.font = `${options.weight || 400} ${sizeMm * px}px ${SHEET_FONT}`;
    ctx.fillStyle = options.color || '#000000';
    ctx.textAlign = options.align || 'center';
    ctx.textBaseline = options.baseline || 'middle';
    ctx.fillText(String(text), x, y);
    ctx.restore();
}

// Разбивает текст на строки по ширине ячейки (для графы «Наименование»)
function wrapSheetText(ctx, text, maxWidth, sizeMm) {
    const px = mmToPx(1);
    ctx.save();
    ctx.font = `600 ${sizeMm * px}px ${SHEET_FONT}`;

    const words = String(text).split(/\s+/).filter(Boolean);
    const lines = [];
    let current = '';

    words.forEach((word) => {
        const candidate = current ? `${current} ${word}` : word;
        if (ctx.measureText(candidate).width > maxWidth && current) {
            lines.push(current);
            current = word;
        } else {
            current = candidate;
        }
    });

    if (current) lines.push(current);
    ctx.restore();

    return lines.length ? lines : [''];
}

// Текст в графе фиксированной ширины: если не влезает — плавно уменьшаем
// кегль, а в крайнем случае обрезаем с многоточием (длинные фамилии/организации)
function drawFittedText(ctx, text, x, y, maxWidthMm, sizeMm, options = {}) {
    const px = mmToPx(1);
    const maxWidth = maxWidthMm * px;
    const weight = options.weight || 400;
    const value = String(text == null ? '' : text);

    ctx.save();
    ctx.fillStyle = options.color || '#000000';
    ctx.textAlign = options.align || 'left';
    ctx.textBaseline = options.baseline || 'middle';

    let size = sizeMm * px;
    ctx.font = `${weight} ${size}px ${SHEET_FONT}`;

    while (size > 4 && ctx.measureText(value).width > maxWidth) {
        size -= 0.2;
        ctx.font = `${weight} ${size}px ${SHEET_FONT}`;
    }

    let fitted = value;
    while (fitted.length > 1 && ctx.measureText(`${fitted}…`).width > maxWidth) {
        fitted = fitted.slice(0, -1);
    }
    if (fitted !== value) fitted += '…';

    ctx.fillText(fitted, x, y);
    ctx.restore();
}

// Основная надпись по ГОСТ 2.104, форма 1 (185 × 55 мм), правый нижний угол:
// таблица изменений и блок подписей слева, наименование / масштаб / лист /
// организация справа.
function drawTitleBlock(ctx, info) {
    const px = mmToPx(1);
    const bx = (SHEET_MM.width - SHEET_MARGIN - TITLE_BLOCK_MM.width) * px;
    const by = (SHEET_MM.height - SHEET_MARGIN - TITLE_BLOCK_MM.height) * px;

    const X = (mm) => bx + mm * px;
    const Y = (mm) => by + mm * px;

    const line = (x1, y1, x2, y2, widthMm = 0.3) => {
        ctx.beginPath();
        ctx.lineWidth = Math.max(widthMm * px, 1);
        ctx.moveTo(X(x1), Y(y1));
        ctx.lineTo(X(x2), Y(y2));
        ctx.stroke();
    };

    ctx.save();
    ctx.strokeStyle = '#000000';

    // Внешний контур штампа — основная линия
    ctx.lineWidth = Math.max(0.5 * px, 1);
    ctx.strokeRect(X(0), Y(0), TITLE_BLOCK_MM.width * px, TITLE_BLOCK_MM.height * px);

    // Левая часть, 65 мм: строки по 5 мм + колонки
    for (let y = 5; y < 55; y += 5) line(0, y, 65, y);
    [7, 17, 40, 55].forEach((x) => line(x, 0, x, 30));    // таблица изменений
    [17, 40, 55].forEach((x) => line(x, 30, x, 55));      // блок подписей
    line(65, 0, 65, 55);

    // Правая часть: обозначение, наименование, масштаб/лист, организация
    line(65, 6, 185, 6);
    line(65, 25, 185, 25);
    line(65, 40, 185, 40);
    [105, 145].forEach((x) => line(x, 25, x, 40));

    // Шапка таблицы изменений
    const changeColumns = [
        { text: 'Изм.', x: 3.5 },
        { text: 'Лист', x: 12 },
        { text: '№ докум.', x: 28.5 },
        { text: 'Подп.', x: 47.5 },
        { text: 'Дата', x: 60 }
    ];
    changeColumns.forEach((cell) => drawSheetText(ctx, cell.text, X(cell.x), Y(2.5), 2.5));

    // Блок подписей: слева — графа, справа — фамилия (если заполнена)
    const signRows = [
        { title: 'Разраб.', value: info.developed },
        { title: 'Пров.', value: info.checked },
        { title: 'Т.контр.', value: '' },
        { title: 'Н.контр.', value: '' },
        { title: 'Утв.', value: '' }
    ];
    signRows.forEach((row, index) => {
        const y = 32.5 + index * 5;
        drawSheetText(ctx, row.title, X(8.5), Y(y), 2.5);
        if (row.value) {
            // Фамилия — в графе 17…40 мм: центр 28.5, иначе текст наезжает
            // на подпись графы (было 18 — имя шло поверх «Разраб.»)
            drawFittedText(ctx, row.value, X(28.5), Y(y), 20, 2.6);
        }
    });

    // Обозначение документа
    drawFittedText(ctx, info.code, X(125), Y(3), 114, 3, { weight: 600, align: 'center' });

    // Наименование проекта (перенос по словам, до трёх строк). Каждую строку
    // дополнительно подгоняем по ширине графы — очень длинные слова не вылезут
    const nameMaxWidthMm = TITLE_BLOCK_MM.width - 65 - 10;
    const nameLines = wrapSheetText(ctx, info.project, nameMaxWidthMm * px, 4.5).slice(0, 3);
    nameLines.forEach((textLine, index) => {
        const offset = (index - (nameLines.length - 1) / 2) * 6;
        drawFittedText(ctx, textLine, X(125), Y(15.5 + offset), nameMaxWidthMm, 4.5, { weight: 600, align: 'center' });
    });

    // Масштаб / Лист / Листов
    const cells = [
        { title: 'Масштаб', value: info.scale, x1: 65, x2: 105 },
        { title: 'Лист', value: info.sheet, x1: 105, x2: 145 },
        { title: 'Листов', value: info.sheets, x1: 145, x2: 185 }
    ];
    cells.forEach((cell) => {
        drawSheetText(ctx, cell.title, X(cell.x1 + 2), Y(28.5), 2.5, { align: 'left' });
        drawFittedText(ctx, cell.value, X((cell.x1 + cell.x2) / 2), Y(34), cell.x2 - cell.x1 - 4, 4, { weight: 600, align: 'center' });
    });

    // Организация
    drawFittedText(ctx, info.org, X(125), Y(47.5), 114, 5, { weight: 600, align: 'center' });

    ctx.restore();
}

// Место 3D-вида на листе: над основной надписью, пропорции кадра сохранены
function getViewRectOnSheet() {
    const px = mmToPx(1);
    const area = {
        x: SHEET_MARGIN_LEFT * px,
        y: SHEET_MARGIN * px,
        width: (SHEET_MM.width - SHEET_MARGIN_LEFT - SHEET_MARGIN) * px,
        height: (SHEET_MM.height - SHEET_MARGIN * 2 - TITLE_BLOCK_MM.height - SHEET_GAP_MM) * px
    };

    const element = renderer ? renderer.domElement : null;
    const aspect = element && element.height
        ? element.width / element.height
        : area.width / area.height;

    let width = area.width;
    let height = width / aspect;
    if (height > area.height) {
        height = area.height;
        width = height * aspect;
    }

    return {
        x: area.x + (area.width - width) / 2,
        y: area.y + (area.height - height) / 2,
        width,
        height
    };
}

// Кадр сцены в data URL. WebGL-буфер читаем синхронно сразу после render:
// при следующей компоновке кадра он очищается, поэтому откладывать нельзя.
// Снимок делается в чертёжном стиле «Hidden Line»: белая модель + чёрные рёбра.
function captureSceneImage() {
    if (!renderer || !camera) return null;

    // Точка-подсказка привязки — служебный элемент интерфейса, в чертёж не идёт
    hideSnapIndicator();
    // Размеры и подписи к этому моменту уже стоят «по камере»
    updateAnnotationLayout();

    let drawingStyle = null;

    // Канвас вьюпорта прозрачный, поэтому белый лист под видом задаём цветом
    // очистки рендерера. scene.background для этого не годится: цветной фон
    // заставляет three.js очищать буфер на каждом проходе renderFrame(), и кадр
    // с включённым сечением выходил пустым белым листом без модели и рёбер.
    const prevClearColor = renderer.getClearColor(new THREE.Color());
    const prevClearAlpha = renderer.getClearAlpha();

    try {
        drawingStyle = applyDrawingStyle();
        renderer.setClearColor(0xffffff, 1);
        renderFrame();
        return renderer.domElement.toDataURL('image/png');
    } catch (err) {
        console.error('[Export] Не удалось прочитать кадр сцены', err);
        return null;
    } finally {
        renderer.setClearColor(prevClearColor, prevClearAlpha);
        restoreDrawingStyle(drawingStyle);
        renderFrame();
    }
}

// Векторный рендерер сцены: создаётся один раз и переиспользуется между
// экспортами (как и WebGL-рендерер, он держит пул SVG-узлов)
let sheetSvgRenderer = null;

// Векторный кадр сцены для экспорта в SVG. SVGRenderer проецирует ту же сцену
// и ту же камеру, что WebGL, поэтому композиция кадра совпадает с PDF-версией,
// но остаётся редактируемой в любом векторном редакторе.
// Возвращает внутреннюю разметку кадра (без корневого <svg> листа).
function captureSceneSvg() {
    if (!renderer || !camera || !scene) return null;

    // Размер берём у WebGL-канвы: пропорции кадра должны совпасть с PDF-листом
    const width = renderer.domElement.width;
    const height = renderer.domElement.height;
    if (!width || !height) return null;

    // Точка-подсказка привязки — служебный элемент интерфейса, в чертёж не идёт
    hideSnapIndicator();
    // Размеры и подписи к этому моменту уже стоят «по камере»
    updateAnnotationLayout();

    if (!sheetSvgRenderer) {
        sheetSvgRenderer = new SVGRenderer();
        sheetSvgRenderer.setQuality('high');
        // Без ограничения точности координаты пишутся «как есть» и файл
        // раздувается в разы: 2 знака после запятой — это 0.01 px (0.002 мм)
        sheetSvgRenderer.setPrecision(2);
    }
    sheetSvgRenderer.setSize(width, height);

    let drawingStyle = null;
    const hiddenSprites = [];

    try {
        drawingStyle = applyDrawingStyle();

        // SVGRenderer рисует спрайты сплошными прямоугольниками цвета
        // материала — подписи размеров и выносок стали бы белыми «кляксами»
        // поверх рёбер. Прячем их на время снимка: линии аннотаций остаются.
        scene.traverse((obj) => {
            if (obj.isSprite && obj.visible) {
                obj.visible = false;
                hiddenSprites.push(obj);
            }
        });

        // Projector читает уже посчитанные мировые матрицы, а WebGL-рендер
        // (который обычно их обновляет) здесь не вызывается
        scene.updateMatrixWorld(true);
        camera.updateMatrixWorld(true);

        sheetSvgRenderer.render(scene, camera);

        const serializer = new XMLSerializer();
        const inner = Array.from(sheetSvgRenderer.domElement.childNodes)
            .map((node) => serializer.serializeToString(node))
            .join('\n');

        return inner || null;
    } catch (err) {
        console.error('[Export SVG] Не удалось построить векторный кадр', err);
        return null;
    } finally {
        hiddenSprites.forEach((sprite) => { sprite.visible = true; });
        restoreDrawingStyle(drawingStyle);
        // Вьювер возвращается к обычному виду сразу, не дожидаясь кадра анимации
        renderFrame();
    }
}

// Локальная копия библиотеки (на случай, если CDN в index.html недоступен)
const EXPORT_LIB_FALLBACK = {
    jspdf: 'libs/jspdf.umd.min.js'
};

function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.async = false;
        script.onload = () => resolve(true);
        script.onerror = () => reject(new Error(`Не удалось загрузить ${src}`));
        document.head.appendChild(script);
    });
}

// jsPDF подключён через CDN (см. index.html). Если CDN недоступен —
// подтягиваем локальную копию из папки libs/.
async function ensureExportLibraries() {
    if (!window.jspdf || !window.jspdf.jsPDF) {
        await loadScriptOnce(EXPORT_LIB_FALLBACK.jspdf).catch((err) => console.warn('[Export]', err));
    }

    if (!window.jspdf || !window.jspdf.jsPDF) {
        throw new Error('библиотека jsPDF недоступна — проверьте папку libs/');
    }
}

// Собирает лист: белая подложка + кадр 3D-вида + рамка со штампом.
// Обе части уже нарисованы на canvas, поэтому композит делаем штатно — без
// внешних «снимателей» DOM и с пиксель-в-пиксель результатом.
async function composeSheetCanvas(sheet, sceneImage, viewRect) {
    const canvas = document.createElement('canvas');
    canvas.width = sheet.canvas.width;
    canvas.height = sheet.canvas.height;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (sceneImage) {
        const view = new Image();
        const loaded = new Promise((resolve) => {
            view.onload = resolve;
            view.onerror = resolve;
        });
        view.src = sceneImage;
        await loaded;

        ctx.drawImage(view, viewRect.x, viewRect.y, viewRect.width, viewRect.height);
    }

    // Рамка и основная надпись ложатся поверх вида
    ctx.drawImage(sheet.canvas, 0, 0);
    return canvas;
}

// ==================== Экспорт чертежа в SVG (вектор) ====================
// Лист собирается как SVG-документ в миллиметрах: рамка, основная надпись и
// сам 3D-вид — векторы, поэтому файл масштабируется без потерь и правится в
// любом редакторе. Растровый PDF-пайплайн (captureSceneImage / composeSheetCanvas
// / jsPDF) не затрагивается — это независимая ветка экспорта.

// Текст в SVG-штампе меряем тем же канвасом и тем же шрифтом, что и растровый
// лист: переносы строк и ужатие кегля совпадают с PDF-версией.
let sheetMeasureContext = null;

function getSheetMeasureContext() {
    if (!sheetMeasureContext) {
        sheetMeasureContext = document.createElement('canvas').getContext('2d');
    }
    return sheetMeasureContext;
}

// Ширина строки в миллиметрах — в тех же единицах, в которых задан лист
function measureSheetTextMm(text, sizeMm, weight = 400) {
    const ctx = getSheetMeasureContext();
    if (!ctx) return 0;

    const px = mmToPx(1);
    ctx.font = `${weight} ${sizeMm * px}px ${SHEET_FONT}`;
    return ctx.measureText(String(text == null ? '' : text)).width / px;
}

// Пользовательские строки (наименование, организация) идут в XML как есть —
// амперсанды и угловые скобки сломали бы документ
function escapeSvgText(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// Координаты и толщины листа — в мм; 0.001 мм заведомо точнее печати
function svgNumber(value) {
    return String(Math.round(value * 1000) / 1000);
}

// Текстовая нода штампа. Шрифт в мм (1 user unit листа = 1 мм), dy="0.35em"
// ставит оптический центр строки на y — аналог textBaseline = 'middle'
function sheetTextSvg(text, xMm, yMm, sizeMm, options = {}) {
    const anchor = options.align === 'left' ? 'start'
        : options.align === 'right' ? 'end' : 'middle';

    return `<text x="${svgNumber(xMm)}" y="${svgNumber(yMm)}"`
        + ' font-family="Roboto, \'Segoe UI\', Arial, sans-serif"'
        + ` font-size="${svgNumber(sizeMm)}"`
        + ` font-weight="${options.weight || 400}" fill="#000000"`
        + ` text-anchor="${anchor}" dy="0.35em">${escapeSvgText(text)}</text>`;
}

// Перенос строк по ширине графы (аналог wrapSheetText для канваса)
function wrapSheetTextSvg(text, maxWidthMm, sizeMm, weight = 600) {
    const words = String(text == null ? '' : text).split(/\s+/).filter(Boolean);
    const lines = [];
    let current = '';

    words.forEach((word) => {
        const candidate = current ? `${current} ${word}` : word;
        if (current && measureSheetTextMm(candidate, sizeMm, weight) > maxWidthMm) {
            lines.push(current);
            current = word;
        } else {
            current = candidate;
        }
    });

    if (current) lines.push(current);
    return lines.length ? lines : [''];
}

// Текст в графе фиксированной ширины: сначала ужимаем кегль (шаг 0.5 мм, но не
// мельче 2 мм), затем обрезаем с многоточием — как drawFittedText для канваса
function fittedTextSvg(text, xMm, yMm, maxWidthMm, sizeMm, options = {}) {
    const weight = options.weight || 400;
    const value = String(text == null ? '' : text);

    let size = sizeMm;
    while (size > 2 && measureSheetTextMm(value, size, weight) > maxWidthMm) {
        size = Math.max(2, size - 0.5);
    }

    let fitted = value;
    while (fitted.length > 1 && measureSheetTextMm(`${fitted}…`, size, weight) > maxWidthMm) {
        fitted = fitted.slice(0, -1);
    }
    if (fitted !== value) fitted += '…';

    return sheetTextSvg(fitted, xMm, yMm, size, { ...options, weight });
}

// Основная надпись по ГОСТ 2.104, форма 1 (185 × 55 мм) — векторный аналог
// drawTitleBlock. Координаты сразу в мм: лист задан в миллиметрах.
function drawTitleBlockSvg(info) {
    const bx = SHEET_MM.width - SHEET_MARGIN - TITLE_BLOCK_MM.width;
    const by = SHEET_MM.height - SHEET_MARGIN - TITLE_BLOCK_MM.height;

    const parts = [];
    const line = (x1, y1, x2, y2, widthMm = 0.3) => {
        parts.push(
            `<line x1="${svgNumber(x1)}" y1="${svgNumber(y1)}" x2="${svgNumber(x2)}" y2="${svgNumber(y2)}"`
            + ` stroke="#000000" stroke-width="${svgNumber(widthMm)}"/>`
        );
    };

    // Внешний контур штампа — основная линия
    parts.push(
        `<rect x="0" y="0" width="${svgNumber(TITLE_BLOCK_MM.width)}" height="${svgNumber(TITLE_BLOCK_MM.height)}"`
        + ' fill="none" stroke="#000000" stroke-width="0.5"/>'
    );

    // Левая часть, 65 мм: строки по 5 мм + колонки
    for (let y = 5; y < 55; y += 5) line(0, y, 65, y);
    [7, 17, 40, 55].forEach((x) => line(x, 0, x, 30));      // таблица изменений
    [17, 40, 55].forEach((x) => line(x, 30, x, 55));        // блок подписей
    line(65, 0, 65, 55);

    // Правая часть: обозначение, наименование, масштаб/лист, организация
    line(65, 6, 185, 6);
    line(65, 25, 185, 25);
    line(65, 40, 185, 40);
    [105, 145].forEach((x) => line(x, 25, x, 40));

    // Шапка таблицы изменений
    [
        { text: 'Изм.', x: 3.5 },
        { text: 'Лист', x: 12 },
        { text: '№ докум.', x: 28.5 },
        { text: 'Подп.', x: 47.5 },
        { text: 'Дата', x: 60 }
    ].forEach((cell) => parts.push(sheetTextSvg(cell.text, cell.x, 2.5, 2.5)));

    // Блок подписей: слева — графа, справа — фамилия (если заполнена)
    [
        { title: 'Разраб.', value: info.developed },
        { title: 'Пров.', value: info.checked },
        { title: 'Т.контр.', value: '' },
        { title: 'Н.контр.', value: '' },
        { title: 'Утв.', value: '' }
    ].forEach((row, index) => {
        const y = 32.5 + index * 5;
        parts.push(sheetTextSvg(row.title, 8.5, y, 2.5));
        if (row.value) parts.push(fittedTextSvg(row.value, 28.5, y, 20, 2.6));
    });

    // Обозначение документа
    parts.push(fittedTextSvg(info.code, 125, 3, 114, 3, { weight: 600 }));

    // Наименование: перенос по словам, до трёх строк, каждая — по ширине графы
    const nameMaxWidthMm = TITLE_BLOCK_MM.width - 65 - 10;
    const nameLines = wrapSheetTextSvg(info.project, nameMaxWidthMm, 4.5).slice(0, 3);
    nameLines.forEach((textLine, index) => {
        const offset = (index - (nameLines.length - 1) / 2) * 6;
        parts.push(fittedTextSvg(textLine, 125, 15.5 + offset, nameMaxWidthMm, 4.5, { weight: 600 }));
    });

    // Масштаб / Лист / Листов
    [
        { title: 'Масштаб', value: info.scale, x1: 65, x2: 105 },
        { title: 'Лист', value: info.sheet, x1: 105, x2: 145 },
        { title: 'Листов', value: info.sheets, x1: 145, x2: 185 }
    ].forEach((cell) => {
        parts.push(sheetTextSvg(cell.title, cell.x1 + 2, 28.5, 2.5, { align: 'left' }));
        parts.push(fittedTextSvg(cell.value, (cell.x1 + cell.x2) / 2, 34, cell.x2 - cell.x1 - 4, 4, { weight: 600 }));
    });

    // Организация
    parts.push(fittedTextSvg(info.org, 125, 47.5, 114, 5, { weight: 600 }));

    return `<g transform="translate(${svgNumber(bx)} ${svgNumber(by)})">\n${parts.join('\n')}\n</g>`;
}

// Лист А4, альбомный: подложка + векторный вид + рамка по ГОСТ 2.301 +
// основная надпись. Размеры страницы в мм, поэтому при печати масштаб 1:1.
function composeSheetSvg(viewSvgInner, info) {
    const mmPerPx = 25.4 / SHEET_DPI;

    // Место вида считаем той же функцией, что и для PDF (она возвращает
    // прямоугольник в пикселях листа при 150 DPI), и переводим его в мм
    const viewRect = getViewRectOnSheet();
    const viewX = viewRect.x * mmPerPx;
    const viewY = viewRect.y * mmPerPx;
    const viewW = viewRect.width * mmPerPx;
    const viewH = viewRect.height * mmPerPx;

    // Внутренние координаты SVGRenderer центрированы (viewBox: -w/2 -h/2 w h),
    // поэтому сдвигаем вид в центр его прямоугольника. Коэффициент k — мм на
    // пиксель кадра: прямоугольник уже вписан в лист с сохранением пропорций,
    // поэтому берём min по сторонам и кадр гарантированно не вылезет за место.
    // Размер кадра — тот же WebGL-канвас, с которого снимался SVG-вид.
    const element = renderer ? renderer.domElement : null;
    const sceneW = element && element.width ? element.width : 0;
    const sceneH = element && element.height ? element.height : 0;
    const scale = (sceneW && sceneH)
        ? Math.min(viewW / sceneW, viewH / sceneH)
        : mmPerPx;

    const transform = `translate(${svgNumber(viewX + viewW / 2)} ${svgNumber(viewY + viewH / 2)})`
        + ` scale(${Number(scale.toFixed(6))})`;

    const frameX = SHEET_MARGIN_LEFT;
    const frameY = SHEET_MARGIN;
    const frameW = SHEET_MM.width - SHEET_MARGIN_LEFT - SHEET_MARGIN;
    const frameH = SHEET_MM.height - SHEET_MARGIN * 2;

    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<svg xmlns="http://www.w3.org/2000/svg" width="${SHEET_MM.width}mm" height="${SHEET_MM.height}mm"`
        + ` viewBox="0 0 ${SHEET_MM.width} ${SHEET_MM.height}">`,
        // Заголовок виден в списке слоёв редактора и в подсказке браузера
        `<title>${escapeSvgText(info.project || 'Чертёж')}</title>`,
        `<desc>Лист А4 по ГОСТ 2.301/2.104, обозначение ${escapeSvgText(info.code || '')}</desc>`,
        `<rect width="${SHEET_MM.width}" height="${SHEET_MM.height}" fill="#ffffff"/>`,
        // xmlns на группе вида: внутренняя разметка SVGRenderer может прийти
        // без объявления пространства имён (XMLSerializer и браузеры кладут его
        // на корень каждого узла), а без него SVG-редактор не отрисует вид
        `<g transform="${transform}" xmlns="http://www.w3.org/2000/svg">`,
        viewSvgInner,
        '</g>',
        // Рамка основной линией — поверх вида, как на растровом листе
        `<rect x="${svgNumber(frameX)}" y="${svgNumber(frameY)}"`
        + ` width="${svgNumber(frameW)}" height="${svgNumber(frameH)}"`
        + ' fill="none" stroke="#000000" stroke-width="0.7"/>',
        drawTitleBlockSvg(info),
        '</svg>'
    ].join('\n');
}

// Экспорт текущего вида в PDF: лист А4 (альбомный) с рамкой и штампом
async function exportPdf() {
    if (!currentModel) {
        showNotification('Сначала загрузите модель', 'info');
        return;
    }

    // Второй экспорт поверх открытого окна не запускаем
    if (isModalOpen()) return;

    const button = document.getElementById('export-pdf');
    if (button) button.disabled = true;

    try {
        // 1. Штамп: графы основной надписи заполняет пользователь,
        // введённые значения запоминаются для следующих экспортов
        const info = await openDrawingInfoModal();
        if (!info) return;      // окно закрыли — лист не формируем

        saveDrawingInfo(info);

        // 2. Кадр 3D-вида в стиле «Hidden Line»: белая модель, чёрные рёбра,
        // размеры и выноски — часть сцены
        const sceneImage = captureSceneImage();
        if (!sceneImage) throw new Error('не удалось получить кадр сцены');

        // 3. Библиотеки (CDN или локальная копия из libs/)
        await ensureExportLibraries();

        // Имя файла не должно ломать путь сохранения (Windows: \ / : * ? " < > |)
        const safeName = info.name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'chertezh';

        // 4. Лист: рамка по ГОСТ 2.301 + основная надпись по ГОСТ 2.104
        const sheet = createSheetCanvas();
        drawSheetFrame(sheet.ctx);
        drawTitleBlock(sheet.ctx, {
            project: info.name,
            code: info.code || info.name,
            scale: info.scale,
            sheet: info.sheet,
            sheets: info.sheets,
            org: info.org,
            developed: info.developed,
            checked: info.checked
        });

        // 5. Композит «3D-вид + рамка/штамп» на одном canvas
        const viewRect = getViewRectOnSheet();
        const sheetCanvas = await composeSheetCanvas(sheet, sceneImage, viewRect);

        // 6. PDF A4, альбомная ориентация: лист занимает всю страницу
        const pdf = new window.jspdf.jsPDF({
            orientation: 'landscape',
            unit: 'mm',
            format: 'a4',
            compress: true
        });
        pdf.addImage(sheetCanvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, SHEET_MM.width, SHEET_MM.height);
        pdf.save(`${safeName}.pdf`);

        showNotification('Чертёж сохранён в PDF', 'success');
    } catch (err) {
        console.error('[Export PDF]', err);
        showNotification('Не удалось создать PDF: ' + (err.message || 'ошибка'), 'error');
    } finally {
        if (button) button.disabled = false;
    }
}

// Экспорт текущего вида в векторный SVG: тот же лист А4, но без растра —
// рамка, штамп и 3D-вид остаются редактируемыми векторами
async function exportSvg() {
    if (!currentModel) {
        showNotification('Сначала загрузите модель', 'info');
        return;
    }

    // Второй экспорт поверх открытого окна не запускаем
    if (isModalOpen()) return;

    const button = document.getElementById('export-svg');
    if (button) button.disabled = true;

    // Сечение на время снимка выключаем, но состояние пользователя помним
    let restoreSection = false;

    try {
        // 1. Штамп: те же графы, что и для PDF, значения запоминаются
        const info = await openDrawingInfoModal();
        if (!info) return;      // окно закрыли — лист не формируем

        saveDrawingInfo(info);

        // 2. SVGRenderer не умеет плоскости отсечения и трафарет: с включённым
        // сечением на лист попал бы «разрезанный» вид. Честнее сказать об этом
        // и снять сечение на время снимка, чем молча отдать пустой лист.
        if (sectionState.enabled) {
            restoreSection = true;
            showNotification('Сечение не поддерживается в SVG, будет экспортирован вид без сечения', 'info');
            setSectionEnabled(false);
        }

        // 3. Векторный кадр 3D-вида в стиле «Чертёж»
        const viewSvg = captureSceneSvg();
        if (!viewSvg) throw new Error('не удалось получить векторный вид сцены');

        // 4. Лист: рамка по ГОСТ 2.301 + основная надпись по ГОСТ 2.104
        const sheetSvg = composeSheetSvg(viewSvg, {
            project: info.name,
            code: info.code || info.name,
            scale: info.scale,
            sheet: info.sheet,
            sheets: info.sheets,
            org: info.org,
            developed: info.developed,
            checked: info.checked
        });

        // 5. Имя файла не должно ломать путь сохранения (Windows: \ / : * ? " < > |),
        // а точка или пробел в конце имени запрещены в NTFS
        const safeName = info.name.replace(/[\\/:*?"<>|]+/g, '-').trim().replace(/[. ]+$/, '')
            || 'chertezh';

        const blob = new Blob([sheetSvg], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${safeName}.svg`;
        // Ссылка на время клика — в документе: так скачивание стартует и там,
        // где клик по «отвязанному» якорю игнорируется
        document.body.appendChild(a);
        a.click();
        a.remove();
        // Ссылку освобождаем после старта загрузки, а не в том же тике
        setTimeout(() => URL.revokeObjectURL(url), 1000);

        showNotification('Чертёж сохранён в SVG', 'success');
    } catch (err) {
        console.error('[Export SVG]', err);
        showNotification('Не удалось создать SVG: ' + (err.message || 'ошибка'), 'error');
    } finally {
        if (restoreSection) setSectionEnabled(true);
        if (button) button.disabled = false;
    }
}

function setupFileInput() {
    const input = document.getElementById('ifc-file-input');
    if (!input) return;
    input.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (file) loadIFCFromFile(file).catch(err => console.error(err));
        e.target.value = '';
    });
}

async function bootstrap() {
    try {
        initScene();
    } catch (e) {
        console.error('[Scene init error]', e);
    }

    setupFileInput();
    setupTreeSearch();
    setupModelColorSelect();
    // Обработчики универсального модального окна (ввод текста, штамп)
    setupModals();
    // Синхронизируем виджеты камеры с фактическим состоянием
    syncViewSelect();
    updateProjectionButton();
    // Кнопка «Очистить» неактивна, пока измерений нет
    updateMeasureClearButton();

    window.addEventListener('keydown', onGlobalKeyDown);

    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
        e.preventDefault();
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            const file = e.dataTransfer.files[0];
            if (file.name.toLowerCase().endsWith('.ifc')) {
                loadIFCFromFile(file).catch(err => console.error(err));
            } else {
                showNotification('Пожалуйста, перетащите IFC файл', 'error');
            }
        }
    });

    console.log('[IFC Viewer] Bootstrap complete');
}

// Esc: отменяет незавершённое измерение, затем выключает режим линейки,
// а вне режима измерений — снимает выделение с элемента.
// Delete/Backspace удаляет выбранную (или последнюю созданную) аннотацию.
// В полях ввода клавиши не перехватываем — у них своя логика (сброс поиска).
function onGlobalKeyDown(event) {
    // Пока открыто модальное окно, сцена на клавиши не реагирует
    if (isModalOpen()) return;

    const target = event.target;
    const tag = target && target.tagName;
    const isEditable = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA'
        || (target && target.isContentEditable);
    if (isEditable) return;

    if (event.key === 'Delete' || event.key === 'Backspace') {
        // preventDefault нужен, чтобы Backspace не увёл браузер на прошлую страницу
        if (deleteSelectedAnnotation()) event.preventDefault();
        return;
    }

    if (event.key !== 'Escape') return;

    if (measureState.pendingPoint) {
        cancelPendingMeasurement();
        return;
    }

    if (calloutState.anchor) {
        cancelPendingCallout();
        return;
    }

    // Подсветка аннотации — отдельный «слой» выбора: Esc снимает только её,
    // оставляя активным инструмент измерения/выноски.
    if (selectedAnnotation) {
        clearAnnotationSelection();
        return;
    }

    // В режиме линейки Esc только выключает инструмент: выделение не трогаем,
    // иначе первый же Esc «разваливал» бы контекст измерения.
    if (measureState.active) {
        setMeasureMode(false);
        return;
    }

    if (calloutState.active) {
        setCalloutMode(false);
        return;
    }

    // Обычный режим: Esc снимает выделение (как клик по пустому месту)
    clearSelection();
}

window.fitView = fitView;
window.setView = setView;
window.setModelColor = setModelColor;
window.toggleProjection = toggleProjection;
window.toggleIsolation = toggleIsolation;
window.toggleMeasureMode = toggleMeasureMode;
window.toggleCalloutMode = toggleCalloutMode;
window.clearMeasurements = clearMeasurements;
window.exportPdf = exportPdf;
window.exportSvg = exportSvg;
window.toggleSection = toggleSection;
window.setSectionAxis = setSectionAxis;
window.setSectionPosition = setSectionPosition;
// Нужна для onclick="clearSelection()" в верхней панели (кнопка «Снять выделение»)
window.clearSelection = clearSelection;
// Кнопка «Удалить» рядом с «Очистить» в панели чертёжных инструментов
window.deleteSelectedAnnotation = deleteSelectedAnnotation;

bootstrap().catch(err => console.error('[Bootstrap fatal]', err));