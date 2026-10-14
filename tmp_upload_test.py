import requests, base64, json

sess = requests.Session()
login = sess.post('http://127.0.0.1:8080/api/login', json={'uid':'admin','password':'000000','remember':False})
print('login', login.json())

png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=')
files = {'file': ('test.png', png, 'image/png')}
upload = sess.post('http://127.0.0.1:8080/api/upload/image', files=files)
print('upload', upload.json())
img_path = upload.json().get('path')

post = sess.post('http://127.0.0.1:8080/api/posts', json={'content':'<p><br></p>', 'images': [img_path], 'attachments': []})
print('post', post.json())
