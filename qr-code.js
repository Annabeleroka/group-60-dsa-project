const qrcode = require("qrcode-generator");

function makeQrImage(ticketCode) {
  const qr = qrcode(0, "M");
  qr.addData(ticketCode, "Byte");
  qr.make();
  return qr.createDataURL(5, 20);
}

module.exports = { makeQrImage };