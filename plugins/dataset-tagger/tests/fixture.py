from pathlib import Path
from PIL import Image
import onnx
from onnx import helper as h, TensorProto as T
import sys, numpy as np, cv2
dest=Path(sys.argv[1])
dest.mkdir(parents=True,exist_ok=True)
src=h.make_tensor_value_info('image',T.FLOAT,[1,32,32,3])
dst=h.make_tensor_value_info('scores',T.FLOAT,[1,3])
graph=h.make_graph([
 h.make_node('ReduceMean',['image'],['means'],axes=[1,2],keepdims=0),
 h.make_node('Div',['means','unit'],['scores'])
], 'tiny-bgr', [src], [dst], [h.make_tensor('unit',T.FLOAT,[1],[255.])])
model=h.make_model(graph,opset_imports=[h.make_opsetid('',17)],ir_version=8)
onnx.checker.check_model(model)
onnx.save(model,str(dest/'colors.onnx'))
(dest/'labels.csv').write_text('name,category\nblue,0\ngreen,9\nred,4\n',encoding='utf-8')
Image.new('RGBA',(24,24),(240,0,0,255)).save(dest/'red.png')
Image.new('RGBA',(24,24),(0,0,0,0)).save(dest/'alpha.png')
v=cv2.VideoWriter(str(dest/'clip.mp4'),cv2.VideoWriter_fourcc(*'mp4v'),6,(64,48))
assert v.isOpened()
for i in range(24):v.write(np.full((48,64,3),(i*9,60,30),dtype='uint8'))
v.release()
