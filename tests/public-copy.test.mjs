import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFDocument, PDFName } from 'pdf-lib';
import { documentProperties, removeDocumentMetadata } from '../web/pdf.mjs';

test('public-copy metadata cleanup removes document and page metadata without changing the source', async () => {
  const source = await PDFDocument.create();
  source.setAuthor('PRIVATE-AUTHOR');
  source.setTitle('PRIVATE-TITLE');
  const page = source.addPage();
  const metadata = PDFName.of('Metadata');
  const documentPacket = source.context.register(source.context.stream('PRIVATE-XMP', { Type: 'Metadata', Subtype: 'XML' }));
  const pagePacket = source.context.register(source.context.stream('PRIVATE-PAGE-XMP', { Type: 'Metadata', Subtype: 'XML' }));
  source.catalog.set(metadata, documentPacket);
  page.node.set(metadata, pagePacket);
  const input = await source.save({ useObjectStreams: false });
  assert.equal((await documentProperties(input)).author, 'PRIVATE-AUTHOR');
  const bytes = await removeDocumentMetadata(input);
  assert.equal((await documentProperties(bytes)).author, undefined);
  const output = await PDFDocument.load(bytes, { updateMetadata: false });
  assert.equal(output.context.trailerInfo.Info, undefined);
  assert.equal(output.catalog.get(metadata), undefined);
  assert.equal(output.getPage(0).node.get(metadata), undefined);
  assert.equal(Buffer.from(bytes).includes('PRIVATE-XMP'), false);
  assert.equal(Buffer.from(bytes).includes('PRIVATE-PAGE-XMP'), false);
  assert.equal((await documentProperties(input)).author, 'PRIVATE-AUTHOR');
});
