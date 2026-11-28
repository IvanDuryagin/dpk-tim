from flask import Flask, request, send_file, send_from_directory, after_this_request
from flask_cors import CORS
import ifcopenshell
import ifcopenshell.geom
import ifcopenshell.util.shape
import trimesh
import tempfile
import os

app = Flask(__name__, static_folder='.', static_url_path='')
CORS(app)

# Увеличиваем лимит размера загружаемого файла до 500 МБ
app.config['MAX_CONTENT_LENGTH'] = 500 * 1024 * 1024

# Запрещаем браузеру кэшировать статику, чтобы app.js всегда был свежим
@app.after_request
def add_header(response):
    response.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0'
    response.headers['Pragma'] = 'no-cache'
    response.headers['Expires'] = '0'
    return response

@app.route('/')
def index():
    return send_from_directory('.', 'index.html')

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

    try:
        ifc_file = ifcopenshell.open(ifc_path)
        settings = ifcopenshell.geom.settings()
        settings.set(settings.USE_WORLD_COORDS, True)
        # WELD_VERTICES предотвращает ошибку "int too big to convert" на Windows
        settings.set(settings.WELD_VERTICES, True) 
        
        scene = trimesh.Scene()
        products = ifc_file.by_type("IfcProduct")
        print(f"Найдено элементов: {len(products)}")
        
        for product in products:
            if product.is_a("IfcOpeningElement") or not product.Representation:
                continue
            try:
                shape = ifcopenshell.geom.create_shape(settings, product)
                if not shape or not shape.geometry:
                    continue
                    
                verts = ifcopenshell.util.shape.get_vertices(shape.geometry)
                faces = ifcopenshell.util.shape.get_faces(shape.geometry)
                
                if len(verts) == 0 or len(faces) == 0:
                    continue
                    
                mesh = trimesh.Trimesh(vertices=verts, faces=faces, process=False)
                
                mesh.metadata = {
                    'GlobalId': product.GlobalId,
                    'Name': product.Name or 'Элемент',
                    'Type': product.is_a()
                }
                scene.add_geometry(mesh, node_name=product.GlobalId, geom_name=product.is_a())
            except Exception as e:
                print(f"Пропущен {product.GlobalId}: {repr(e)}")
                continue

        if len(scene.geometry) == 0:
            return "Не удалось извлечь геометрию из IFC файла", 400

        scene.export(glb_path)
        
        # Удаляем временные файлы ПОСЛЕ того, как Flask отдаст их клиенту
        @after_this_request
        def remove_files(response):
            try:
                if os.path.exists(ifc_path):
                    os.remove(ifc_path)
                if os.path.exists(glb_path):
                    os.remove(glb_path)
            except Exception as e:
                print(f"Не удалось удалить временные файлы: {e}")
            return response

        return send_file(glb_path, as_attachment=True, download_name="model.glb")
        
    except Exception as e:
        print("Критическая ошибка:", repr(e))
        # В случае ошибки чистим файлы немедленно
        try:
            if os.path.exists(ifc_path):
                os.remove(ifc_path)
            if os.path.exists(glb_path):
                os.remove(glb_path)
        except Exception:
            pass
        return f"Ошибка конвертации: {repr(e)}", 500

if __name__ == '__main__':
    print("Сервер запущен на http://localhost:8080")
    app.run(port=8080, debug=False)