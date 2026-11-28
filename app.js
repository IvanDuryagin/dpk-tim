import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

window.__ifcAppReady = true;

let scene, camera, renderer, controls;
let currentModel = null;
let currentFileName = '';
let highlightMesh = null;
const originalMaterials = new Map();

const raycaster = new THREE.Raycaster();
const mouse = new THREE.Vector2();
const mouseDownPos = { x: 0, y: 0 };
let mouseDownTime = 0;

const highlightMaterial = new THREE.MeshBasicMaterial({
    color: 0x60a5fa,
    transparent: true,
    opacity: 0.5,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide
});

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

function showLoading(show) {
    const el = document.getElementById('loading-indicator');
    if (el) el.style.display = show ? 'flex' : 'none';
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

    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(window.devicePixelRatio || 1);
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.setClearColor(0x000000, 0);
    container.appendChild(renderer.domElement);

    scene = new THREE.Scene();

    camera = new THREE.PerspectiveCamera(60, container.clientWidth / Math.max(container.clientHeight, 1), 0.1, 100000);
    camera.position.set(15, 15, 15);

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.screenSpacePanning = true;
    controls.update();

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

    animate();
}

function onResize() {
    const container = document.getElementById('viewer-container');
    if (!container || !renderer || !camera) return;
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (w === 0 || h === 0) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
}

function animate() {
    requestAnimationFrame(animate);
    if (controls) controls.update();
    if (renderer && scene && camera) renderer.render(scene, camera);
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
    showLoading(true);
    setEmptyState(false);
    clearSelection();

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

        const blob = await response.blob();
        const url = URL.createObjectURL(blob);

        const loader = new GLTFLoader();
        const gltf = await loader.loadAsync(url);
        URL.revokeObjectURL(url);

        currentModel = gltf.scene;

        const box = new THREE.Box3().setFromObject(currentModel);
        if (!box.isEmpty()) {
            const center = box.getCenter(new THREE.Vector3());
            currentModel.position.sub(center);
        }

        scene.add(currentModel);
        currentFileName = file.name;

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

        showLoading(false);
        showNotification('Модель загружена: ' + file.name, 'success');
    } catch (err) {
        console.error('[Load error]', err);
        showLoading(false);
        setEmptyState(true);
        showNotification('Ошибка: ' + (err.message || 'неизвестная'), 'error');
    }
}

function fitView() {
    if (!currentModel) {
        showNotification('Сначала загрузите модель', 'info');
        return;
    }

    const box = new THREE.Box3().setFromObject(currentModel);
    if (box.isEmpty()) return;

    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z);
    if (maxDim <= 0) return;

    const fov = camera.fov * Math.PI / 180;
    let distance = Math.abs(maxDim / 2 / Math.tan(fov / 2)) * 2.2;
    if (distance < maxDim) distance = maxDim * 1.8;

    camera.position.set(center.x + distance * 0.7, center.y + distance * 0.6, center.z + distance * 0.9);
    camera.near = Math.max(maxDim / 5000, 0.05);
    camera.far = Math.max(maxDim * 100, 2000);
    camera.updateProjectionMatrix();

    controls.target.copy(center);
    controls.update();
}

function buildSpatialTree(model) {
    const treeContainer = document.getElementById('ifc-tree');
    if (!treeContainer) return;
    treeContainer.innerHTML = '';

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
            mContent.innerHTML = `<span class="tree-spacer"></span><span class="tree-label" title="${escapeHtml(name)}">${escapeHtml(name)}</span>`;
            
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

function handleCanvasClick(event) {
    if (!currentModel) return;
    const rect = renderer.domElement.getBoundingClientRect();
    mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    raycaster.setFromCamera(mouse, camera);
    const intersects = raycaster.intersectObject(currentModel, true);

    if (intersects.length > 0) {
        const hit = intersects[0].object;
        if (hit.isMesh) selectMesh(hit);
    } else {
        clearSelection();
    }
}

function selectMesh(mesh) {
    if (highlightMesh && originalMaterials.has(highlightMesh)) {
        highlightMesh.material = originalMaterials.get(highlightMesh);
    }
    
    highlightMesh = mesh;
    originalMaterials.set(mesh, mesh.material);
    mesh.material = highlightMaterial;

    const meta = mesh.userData || {};
    renderProperties(mesh, meta);
}

function clearSelection() {
    if (highlightMesh && originalMaterials.has(highlightMesh)) {
        highlightMesh.material = originalMaterials.get(highlightMesh);
        originalMaterials.delete(highlightMesh);
    }
    highlightMesh = null;

    document.querySelectorAll('.tree-label.selected').forEach(el => el.classList.remove('selected'));
    const panel = document.getElementById('properties-panel');
    if (panel) panel.innerHTML = '<p class="props-empty">Выберите элемент в 3D модели или в дереве слева</p>';
}

function renderProperties(mesh, meta) {
    const container = document.getElementById('properties-panel');
    if (!container) return;
    container.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'props-header';
    
    const name = meta.Name || 'Элемент';
    const type = meta.Type || 'Неизвестно';
    
    header.innerHTML = `
        <div class="props-name">${escapeHtml(name)}</div>
        <div class="props-type">${escapeHtml(type)}</div>
    `;
    container.appendChild(header);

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

window.fitView = fitView;
bootstrap().catch(err => console.error('[Bootstrap fatal]', err));