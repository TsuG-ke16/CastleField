import { NodeIO } from '@gltf-transform/core';
import { KHRONOS_EXTENSIONS } from '@gltf-transform/extensions';
const io = new NodeIO().registerExtensions(KHRONOS_EXTENSIONS);
const doc = await io.read(process.argv[2]);
for (const n of doc.getRoot().listNodes()) { if (n.getCamera()) n.setCamera(null); }
for (const c of doc.getRoot().listCameras()) c.dispose();
for (const e of doc.getRoot().listExtensionsUsed()) if (e.extensionName === 'KHR_lights_punctual') {
  for (const n of doc.getRoot().listNodes()) n.setExtension('KHR_lights_punctual', null);
  e.dispose();
}
await io.write(process.argv[3], doc);
