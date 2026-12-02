from flask import Flask, request, send_from_directory, Response
from flask_cors import CORS
import ifcopenshell
import ifcopenshell.geom
import ifcopenshell.util.shape
import trimesh
import tempfile
import os
import multiprocessing
import time
import sys

# PyInstaller --onefile распаковывает статику во временную папку и подставляет её
# путь в sys._MEIPASS. В режиме разработки (python server.py) BASE_PATH — папка
# самого server.py, поэтому поведение не меняется.
if getattr(sys, 'frozen', False):
    BASE_PATH = sys._MEIPASS
else:
    BASE_PATH = os.path.dirname(os.path.abspath(__file__))

# static_url_path='' сохранён: index.html ссылается на app.js/style.css/libs/fonts
# из корня, а не из /static/, поэтому раздаётся весь BASE_PATH.
app = Flask(__name__, static_folder=BASE_PATH, static_url_path='')
CORS(app)

# Увеличиваем лимит размера загружаемого файла до 500 МБ
app.config['MAX_CONTENT_LENGTH'] = 500 * 1024 * 1024


# ---------------------------------------------------------------------------
# Настройки конвертации больших IFC (десятки тысяч элементов)
# ---------------------------------------------------------------------------

def _env_int(name, default):
    try:
        return int(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


# ifcopenshell.geom.iterator распараллеливает разбор геометрии на уровне C++.
# Это и есть поддерживаемый в ifcopenshell аналог multiprocessing: отдельные
# Python-процессы не нужны (каждому пришлось бы заново открывать IFC-файл и
# сериализовать результаты обратно в родительский процесс).
CPU_COUNT = multiprocessing.cpu_count() or 1
GEOM_THREADS = max(1, _env_int('IFC_GEOM_THREADS', CPU_COUNT))

# Базовое слияние геометрии: все меши одного IFC-типа (например, все IfcWall)
# склеиваются в один узел GLB. Это уменьшает количество узлов отрисовки, но
# клик по модели начинает выбирать всю группу однотипных элементов, а не
# отдельный элемент (пер-элементные свойства/изоляция на фронтенде при этом
# теряют смысл). Поэтому по умолчанию режим выключен — включается явно:
#     IFC_MERGE_BY_TYPE=1 python server.py
MERGE_BY_TYPE = os.environ.get('IFC_MERGE_BY_TYPE', '0') == '1'

# Запрещаем браузеру кэшировать статику, чтобы app.js всегда был свежим
@app.after_request
def add_header(response):
    response.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0'
    response.headers['Pragma'] = 'no-cache'
    response.headers['Expires'] = '0'
    return response

@app.route('/')
def index():
    # Абсолютный BASE_PATH, а не '.': во frozen-сборке рабочий каталог — папка
    # .exe (dist/), и относительный путь там привёл бы к 404 на главной.
    return send_from_directory(BASE_PATH, 'index.html')


@app.route('/favicon.svg')
def favicon():
    """Отдаёт иконку вкладки из корня проекта.

    Правило статики ('/<path:filename>') нашло бы файл и само, но явный route
    фиксирует MIME-тип image/svg+xml и max_age=0: иначе браузер может
    закешировать битую или устаревшую иконку. Заголовок Cache-Control: no-store
    дополнительно ставит add_header (after_request) — он применяется ко всем
    ответам, включая этот. conditional=False отключает ответ 304 по ETag:
    если клиент всё же пришлёт If-None-Match, он получит актуальный файл, а не
    «не изменилось» — иконка не залипнет на старой версии после замены.
    """
    return send_from_directory(
        BASE_PATH, 'favicon.svg',
        mimetype='image/svg+xml',
        max_age=0,
        conditional=False,
    )


@app.route('/favicon.ico')
def favicon_ico():
    """Отдаёт .ico-фолбэк для старых браузеров и иконку из бандла .exe.

    Файл сгенерирован из того же favicon.svg (16/32/48/256), поэтому рисунок
    во вкладке и в проводнике Windows одинаковый. mimetype фиксируем явно, а
    conditional=False отключает 304 — иначе после замены иконки браузер может
    остаться на закешированной старой версии.
    """
    return send_from_directory(
        BASE_PATH, 'favicon.ico',
        mimetype='image/x-icon',
        max_age=0,
        conditional=False,
    )


def _create_iterator(settings, ifc_file):
    """Создаёт C++ итератор геометрии с фильтрацией проёмов.

    IfcOpeningElement не должен попадать в сцену: это вырезы в стенах/плитах,
    их геометрия уже учтена булевыми операциями при обработке родителя.
    """
    return ifcopenshell.geom.iterator(
        settings,
        ifc_file,
        num_threads=GEOM_THREADS,
        exclude=['IfcOpeningElement'],
    )


def _element_to_mesh(element, used_node_names, fallback_index):
    """Превращает элемент итератора в trimesh.Trimesh с IFC-метаданными.

    Возвращает (mesh, node_name) или (None, None), если у элемента нет
    пригодной для просмотра геометрии.
    """
    geometry = getattr(element, 'geometry', None)
    if geometry is None:
        return None, None

    verts = ifcopenshell.util.shape.get_vertices(geometry)
    faces = ifcopenshell.util.shape.get_faces(geometry)
    if len(verts) == 0 or len(faces) == 0:
        return None, None

    # Метаданные берём прямо из элемента итератора — без повторного поиска
    # продукта в IFC. guid/name/type заполняются C++ ядром.
    guid = element.guid or f'element_{fallback_index}'
    name = element.name or 'Элемент'
    ifc_type = element.type or 'IfcProduct'

    mesh = trimesh.Trimesh(vertices=verts, faces=faces, process=False)
    mesh.metadata = {
        'GlobalId': guid,
        'Name': name,
        'Type': ifc_type,
    }

    # trimesh молча перезаписывает узел с уже существующим именем, поэтому
    # гарантируем уникальность (на случай нескольких репрезентаций продукта).
    node_name = guid
    if node_name in used_node_names:
        node_name = f'{guid}_{fallback_index}'
    used_node_names.add(node_name)

    return mesh, node_name



@app.route('/convert', methods=['POST'])
def convert_ifc():
    file = request.files.get('file')
    if not file:
        return "No file provided", 400

    tmp_ifc = tempfile.NamedTemporaryFile(delete=False, suffix='.ifc')
    ifc_path = tmp_ifc.name
    tmp_ifc.close()
    file.save(ifc_path)

    glb_path = ifc_path + '.glb'

    def cleanup_files():
        for path in (ifc_path, glb_path):
            try:
                if os.path.exists(path):
                    os.remove(path)
            except Exception as e:
                print(f"Не удалось удалить временный файл {path}: {e}")

    try:
        started = time.time()
        ifc_file = ifcopenshell.open(ifc_path)

        settings = ifcopenshell.geom.settings()
        settings.set('use-world-coords', True)
        # WELD_VERTICES предотвращает ошибку "int too big to convert" на Windows
        # и заодно склеивает дублирующиеся вершины — меньше данных в GLB.
        settings.set('weld-vertices', True)

        products_total = len(ifc_file.by_type('IfcProduct'))
        print(f"Найдено элементов: {products_total}; потоков геометрии: {GEOM_THREADS}; "
              f"слияние по типам: {'вкл' if MERGE_BY_TYPE else 'выкл'}")

        iterator = _create_iterator(settings, ifc_file)
        if not iterator.initialize():
            cleanup_files()
            return "Не удалось извлечь геометрию из IFC файла", 400

        scene = trimesh.Scene()
        used_node_names = set()
        # При включённом слиянии копим меши по IFC-типу и склеиваем в конце.
        merged_parts = {} if MERGE_BY_TYPE else None
        processed = 0
        skipped = 0
        last_progress = -1

        while True:
            try:
                element = iterator.get()
            except Exception as e:
                # Ошибка на конкретном элементе не должна обрывать конвертацию.
                skipped += 1
                print(f"Пропущен элемент (iterator.get): {repr(e)}")
                if not iterator.next():
                    break
                continue

            try:
                mesh, node_name = _element_to_mesh(element, used_node_names, processed)
                if mesh is not None:
                    if MERGE_BY_TYPE:
                        merged_parts.setdefault(mesh.metadata['Type'], []).append(mesh)
                    else:
                        scene.add_geometry(
                            mesh,
                            node_name=node_name,
                            geom_name=mesh.metadata['Type'],
                        )
                    processed += 1
                else:
                    skipped += 1
            except Exception as e:
                skipped += 1
                print(f"Пропущен элемент: {repr(e)}")

            # Прогресс итератора (0..100) печатаем не чаще, чем раз в 5%.
            progress = iterator.progress()
            if progress - last_progress >= 5:
                last_progress = progress
                elapsed = time.time() - started
                print(f"Геометрия: {progress}% ({processed} мешей, пропущено {skipped}, {elapsed:.0f} c)")

            if not iterator.next():
                break

        if MERGE_BY_TYPE:
            for ifc_type, meshes in merged_parts.items():
                try:
                    combined = trimesh.util.concatenate(meshes) if len(meshes) > 1 else meshes[0]
                except Exception as e:
                    print(f"Не удалось слить {ifc_type}: {repr(e)}; добавляю по отдельности")
                    for i, mesh in enumerate(meshes):
                        scene.add_geometry(mesh, node_name=f'{ifc_type}_{i}', geom_name=ifc_type)
                    continue
                combined.metadata = {
                    'GlobalId': f'merged:{ifc_type}',
                    'Name': f'{ifc_type} ({len(meshes)} элем.)',
                    'Type': ifc_type,
                }
                scene.add_geometry(combined, node_name=f'merged_{ifc_type}', geom_name=ifc_type)

        if len(scene.geometry) == 0:
            cleanup_files()
            return "Не удалось извлечь геометрию из IFC файла", 400

        scene.export(glb_path)
        elapsed = time.time() - started
        size_mb = os.path.getsize(glb_path) / (1024 * 1024)
        print(f"Готово: {len(scene.geometry)} геометрий, {elapsed:.1f} c, GLB {size_mb:.1f} МБ")

        glb_size = os.path.getsize(glb_path)

        def stream_glb(path):
            """Отдаёт GLB чанками и гарантированно чистит временные файлы.

            На Windows нельзя удалить файл, пока он открыт, поэтому очистка
            выполняется в finally после закрытия файла: и при успешной
            отправке, и при обрыве соединения клиентом.
            """
            try:
                with open(path, 'rb') as fh:
                    while True:
                        chunk = fh.read(1024 * 1024)
                        if not chunk:
                            break
                        yield chunk
            finally:
                cleanup_files()

        # Явный Content-Length нужен фронтенду для реального прогресса
        # скачивания (fetch + ReadableStream в app.js).
        return Response(
            stream_glb(glb_path),
            mimetype="model/gltf-binary",
            headers={
                "Content-Disposition": 'attachment; filename="model.glb"',
                "Content-Length": str(glb_size),
            },
        )

    except Exception as e:
        print("Критическая ошибка:", repr(e))
        # В случае ошибки чистим файлы немедленно
        cleanup_files()
        return f"Ошибка конвертации: {repr(e)}", 500


if __name__ == '__main__':
    # В оконной сборке (PyInstaller --noconsole) sys.stdout/sys.stderr равны None,
    # и первый же print() внутри /convert уронил бы обработчик с AttributeError.
    # Поэтому в frozen-режиме направляем вывод в лог рядом с .exe.
    if getattr(sys, 'frozen', False) and (sys.stdout is None or sys.stderr is None):
        _log = open(os.path.join(os.path.dirname(sys.executable), 'TIM-DPK.log'),
                    'a', encoding='utf-8', buffering=1)
        sys.stdout = sys.stdout or _log
        sys.stderr = sys.stderr or _log

    print(f"Сервер запущен на http://localhost:8080 (потоков геометрии: {GEOM_THREADS})")

    # Браузер открываем из отдельного потока: app.run() блокирует основной поток,
    # а фиксированная пауза ненадёжна — распаковка --onefile и импорт ifcopenshell
    # занимают разное время. Ждём, пока порт начнёт принимать соединения, и только
    # потом зовём браузер (иначе вкладка откроется на «connection refused»).
    import socket
    import threading
    import webbrowser

    def _open_browser_when_ready(url, port, timeout=60):
        deadline = time.time() + timeout
        while time.time() < deadline:
            with socket.socket() as probe:
                probe.settimeout(0.5)
                if probe.connect_ex(('127.0.0.1', port)) == 0:
                    webbrowser.open(url)
                    return
            time.sleep(0.2)

    threading.Thread(
        target=_open_browser_when_ready,
        args=('http://127.0.0.1:8080', 8080),
        daemon=True,
    ).start()

    # threaded=True: пока один запрос конвертирует большой IFC, остальные
    # запросы (статика, index.html) продолжают обслуживаться.
    # У встроенного сервера Werkzeug нет таймаута на выполнение запроса —
    # соединение не оборвётся, пока идёт конвертация. Если сервер будет
    # опубликован через nginx/gunicorn, увеличьте там proxy_read_timeout /
    # --timeout (например, до 600 с).
    # use_reloader=False обязателен для PyInstaller: иначе перезагрузчик
    # запускает второй процесс и .exe дублируется/зависает.
    app.run(port=8080, debug=False, threaded=True, use_reloader=False)