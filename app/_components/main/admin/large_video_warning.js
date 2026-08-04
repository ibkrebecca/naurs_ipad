"use client";

import { Modal } from "react-bootstrap";
import { CloseSquare, TickSquare } from "iconsax-react";

const formatMB = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/**
 * Shown after compression when a video is still large enough to load slowly
 * for visitors. The admin can keep it anyway or pick a different clip.
 */
const LargeVideoWarning = ({ size, threshold, onKeep, onDiscard }) => (
  <Modal show centered backdrop="static" onHide={onDiscard}>
    <Modal.Header closeButton>
      <Modal.Title className="h4">This video is large</Modal.Title>
    </Modal.Header>

    <Modal.Body>
      <p className="mb-2">
        Even after compressing, this video is <b>{formatMB(size)}</b> — above
        the {formatMB(threshold)} we aim for.
      </p>
      <p className="mb-0 text-muted">
        It will still work, but visitors on slower connections will see the
        still image for a while before it starts playing. A shorter clip is
        usually the easiest fix.
      </p>
    </Modal.Body>

    <Modal.Footer className="d-flex justify-content-between">
      <button
        type="button"
        onClick={onDiscard}
        className="btn bg-danger text-white"
      >
        <CloseSquare size={20} color="white" />
        Choose Another
      </button>

      <button type="button" onClick={onKeep} className="btn btn-dark">
        <TickSquare size={20} color="white" />
        Use It Anyway
      </button>
    </Modal.Footer>
  </Modal>
);

export default LargeVideoWarning;
