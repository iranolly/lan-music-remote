"""Convert a float16-heavy ONNX graph (computed in FP16, I/O cast to FP32) to FP32."""
import sys
from pathlib import Path
import numpy as np
import onnx
from onnx import helper, numpy_helper, TensorProto


def convert_tensor(t: TensorProto) -> TensorProto:
    if t.data_type != TensorProto.FLOAT16:
        return t
    arr = numpy_helper.to_array(t).astype(np.float32)
    new = numpy_helper.from_array(arr, name=t.name)
    if t.doc_string:
        new.doc_string = t.doc_string
    return new


def convert_value_info(vi):
    tt = vi.type.tensor_type
    if tt.elem_type == TensorProto.FLOAT16:
        tt.elem_type = TensorProto.FLOAT


def convert_graph(g):
    # initializers
    for i, init in enumerate(g.initializer):
        if init.data_type == TensorProto.FLOAT16:
            g.initializer[i].CopyFrom(convert_tensor(init))
    for i, vi in enumerate(g.value_info):
        convert_value_info(vi)
    for vi in list(g.input) + list(g.output):
        convert_value_info(vi)
    # node attributes (Constant tensors), Cast targets, nested subgraphs
    for node in g.node:
        for attr in node.attribute:
            if attr.type == onnx.AttributeProto.TENSOR and attr.t.data_type == TensorProto.FLOAT16:
                new_t = convert_tensor(attr.t)
                attr.t.CopyFrom(new_t)
            elif attr.type == onnx.AttributeProto.TENSORS:
                for idx, t in enumerate(attr.tensors):
                    if t.data_type == TensorProto.FLOAT16:
                        attr.tensors[idx].CopyFrom(convert_tensor(t))
            elif attr.type == onnx.AttributeProto.GRAPH:
                convert_graph(attr.g)
            elif attr.type == onnx.AttributeProto.GRAPHS:
                for sub in attr.graphs:
                    convert_graph(sub)
        if node.op_type == 'Cast':
            for attr in node.attribute:
                if attr.name == 'to' and attr.i == TensorProto.FLOAT16:
                    attr.i = TensorProto.FLOAT


def main(src, dst):
    m = onnx.load(src)
    convert_graph(m.graph)
    # Drop stale fp16 intermediate value types if present; keep model valid
    try:
        onnx.checker.check_model(m)
    except Exception as e:
        print('checker warning:', e)
    Path(dst).parent.mkdir(parents=True, exist_ok=True)
    onnx.save(m, dst)
    print('saved', dst, Path(dst).stat().st_size)

if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
