Project: High-Speed Peer-to-Peer Large File Transfer Web Application

1. Project Overview

Build a self-hosted, browser-based file transfer application that allows two people to securely send and receive extremely large files (30–40 GB or more) over the internet.

The application should function as a private alternative to WeTransfer, but with direct peer-to-peer file transfers wherever possible.

The primary objective is to transfer large video and audio files without uploading them to a central cloud storage server.

The application must be designed around reliability, fault tolerance, network resilience, memory efficiency and transfer recovery.

Core principle: The server should coordinate connections, authenticate users and manage rooms, but should NOT handle actual file data during normal transfers.

2. Core Architecture

Use a peer-to-peer architecture based on WebRTC DataChannels.

Recommended technology stack

* Frontend: React + TypeScript + Vite
* Backend: Node.js + Express
* Real-time signaling: Socket.IO
* File transfer: WebRTC DataChannels
* Connection traversal: STUN and TURN
* TURN server: Coturn
* Styling: Tailwind CSS
* Frontend hosting: Vercel or equivalent
* Backend hosting: A reliable VPS or equivalent
* Deployment: Docker and Docker Compose

Keep the architecture modular so individual components can be replaced without rewriting the entire application.

3. User Workflow

Sender

1. Opens the website.
2. Clicks “Create Transfer Room”.
3. The backend generates a unique room ID and secure joining token.
4. Sender selects one or multiple files from their computer.
5. Sender shares the room ID or QR code with the receiver.
6. Sender waits for the receiver to join.
7. Once the connection is established, the sender initiates the transfer.
8. Sender can monitor transfer progress, speed and connection status.

Receiver

1. Opens the website.
2. Enters the room ID or opens the shared link.
3. Joins the transfer room.
4. Sees the available files and their sizes.
5. Selects the destination folder on their computer.
6. Accepts the transfer.
7. Receives files directly into the selected destination.
8. Can monitor progress, pause, resume and verify completed files.

Do not require user registration for the initial version.

4. Critical Requirement: Large File Handling

The application must reliably support files of at least 40 GB.

Never load an entire file into browser memory.

Implement:

* Chunk-based file reading.
* Chunk-based transmission over WebRTC.
* Configurable chunk sizes, initially around 256 KB.
* Adaptive chunk sizing if benchmarks justify it.
* A bounded sending queue.
* Receiver-side buffering limits.
* Backpressure using WebRTC DataChannel bufferedAmount and bufferedAmountLowThreshold.
* Sequential or controlled parallel chunk processing.
* Incremental writing to disk through the File System Access API.
* A fallback download mechanism for browsers without compatible filesystem APIs.

The receiver must write incoming chunks directly to disk instead of accumulating the complete file in RAM.

The application must not impose an arbitrary file-size limit through its own implementation.

5. Network Reliability and Fault Tolerance

This is the most important part of the project.

The application must be designed to handle unstable internet connections.

A. Network interruptions

Handle:

* Temporary internet disconnections.
* Wi-Fi switching.
* Connection timeouts.
* WebRTC DataChannel closures.
* Sudden changes in network quality.
* High packet latency.
* Network congestion.
* Temporary TURN server unavailability.

Implement automatic reconnection with exponential backoff and jitter.

Do not automatically restart a transfer from zero after a connection failure.

B. Transfer resumption

Implement a persistent transfer-state mechanism.

Maintain:

* Transfer ID.
* File metadata.
* File size.
* File name.
* Chunk size.
* Last successfully written chunk.
* Received chunk ranges or bitmap.
* Transfer status.
* File integrity information.

When a connection drops:

1. Preserve the transfer state.
2. Attempt to re-establish the WebRTC connection.
3. Exchange transfer metadata again.
4. Ask the receiver which chunks have already been written successfully.
5. Resume from the missing chunks.
6. Verify file integrity after completion.

The resume mechanism must not depend entirely on the signaling server remaining online.

Persist receiver-side transfer metadata using IndexedDB or an equivalent durable local mechanism.

The sender must also retain the original file handle or request the user to reselect the original file if the browser session no longer has access to it.

Do not claim that a transfer can resume after every browser or computer restart unless the relevant file handles and state have been successfully restored.

C. Server stoppage

The signaling server must not become a single point of failure for an ongoing transfer.

Design the system so that:

* Existing WebRTC connections can continue transferring files if the signaling server temporarily goes offline.
* An established P2P DataChannel does not require continuous signaling-server communication.
* If the server restarts, active transfers should not lose their already established connection.
* Users should be able to reconnect to the signaling server and restore room state.
* Room state should be persisted where necessary.
* Signaling should support reconnection and rejoining existing rooms.
* Room expiration and cleanup should be handled safely.

Document the limitations: if the actual peer connection drops, signaling infrastructure or an alternative connection mechanism will be needed to establish a new connection.

D. Connection establishment

Implement:

* STUN-based direct connection establishment.
* ICE candidate exchange.
* TURN relay fallback.
* ICE restart when appropriate.
* Connection health monitoring.

Prefer direct P2P connections to minimize server bandwidth and costs.

If direct connectivity fails, attempt a TURN relay connection.

Make TURN configuration environment-driven rather than hardcoded.

6. Transfer Performance

The application should optimize for throughput without exhausting browser resources.

Implement:

* Adaptive flow control.
* Configurable chunk sizes.
* Bounded memory usage.
* Efficient file reading and writing.
* Transfer speed measurement.
* Estimated time remaining.
* Network state monitoring.
* Detection of stalled transfers.
* Safe retries for failed or missing chunks.

Do not create unlimited promises or queues.

The sender must slow down when the receiver cannot process incoming data quickly enough.

The application should expose metrics such as:

* Current transfer speed.
* Average transfer speed.
* Total transferred bytes.
* Remaining bytes.
* Percentage completed.
* Number of chunks transferred.
* Number of retries.
* Connection type (direct or relayed).

7. File Integrity and Security

File integrity is mandatory.

Implement:

* SHA-256 hashing.
* Per-chunk integrity verification where practical.
* Final file integrity verification.
* File metadata validation.
* Secure room tokens.
* Expiring room access.
* Input validation.
* Rate limiting on signaling endpoints.
* Protection against unauthorized room joining.
* HTTPS and secure WebSocket connections.
* WebRTC’s built-in encrypted transport.

Never expose room credentials or TURN server secrets in client-side source code.

Use short-lived TURN credentials.

A receiver must explicitly approve incoming transfers.

8. Minimal User Interface

Keep the frontend clean, minimal and functional.

No unnecessary animations, complicated dashboards or decorative elements.

Main screen

* Application name and simple branding.
* Create Transfer button.
* Join Transfer button.

Transfer room screen

* Room ID.
* Copy link button.
* QR code.
* Connected user status.
* Selected files and sizes.
* Start transfer button.

Active transfer screen

Display:

* File name.
* File size.
* Progress bar.
* Transfer percentage.
* Current transfer speed.
* Estimated remaining time.
* Connection status.
* Pause/resume button.
* Cancel button.
* Retry/reconnect status.

The receiver should be able to select the local destination folder before receiving files.

Use the File System Access API where supported.

Clearly communicate when the browser does not support the required folder-writing functionality.

9. Browser Compatibility

Prioritize desktop browsers:

* Google Chrome.
* Microsoft Edge.

Support Firefox and Safari where feasible.

Account for differences in filesystem APIs, WebRTC behavior and browser permission policies.

Do not silently fall back to memory-based file buffering for large files.

If a browser cannot safely support the required large-file workflow, display a clear compatibility warning.

10. Testing Requirements

Do not consider the project complete merely because two browsers can transfer a small file.

Create a proper testing strategy.

Test the following scenarios:

1. Transfer a 100 MB file.
2. Transfer a 5 GB file.
3. Transfer a 40 GB file.
4. Transfer multiple files in one session.
5. Disconnect the sender’s internet temporarily.
6. Disconnect the receiver’s internet temporarily.
7. Restart the signaling server during an active transfer.
8. Restart the signaling server before establishing a connection.
9. Simulate slow internet.
10. Simulate high latency.
11. Simulate network switching.
12. Force a WebRTC connection failure.
13. Test TURN relay fallback.
14. Close and reopen a browser and test recovery where supported.
15. Verify that completed files match their original SHA-256 hashes.
16. Test a receiver with limited available disk space.

Track memory consumption during large transfers.

A 40 GB transfer must not result in anything close to 40 GB of browser RAM usage.

Create automated tests for chunk ordering, missing chunks, duplicate chunks, resume logic and integrity validation.

11. Deployment and Infrastructure

The application should be self-hostable.

Provide:

* Dockerfiles.
* Docker Compose configuration.
* Environment variable examples.
* Backend deployment instructions.
* Frontend deployment instructions.
* Coturn setup instructions.
* HTTPS configuration.
* Reverse proxy configuration.
* Logging and monitoring.
* Health-check endpoints.
* Backup and recovery guidance for persistent room metadata.

The application should remain usable without any third-party file-storage provider.

Minimize recurring infrastructure costs.

12. Engineering and Development Guidelines

Before writing the complete implementation:

1. Design and explain the architecture.
2. Identify potential bottlenecks and failure points.
3. Explain the limitations of browser-based file transfers.
4. Define the transfer protocol and chunk acknowledgment strategy.
5. Define the reconnection and resume mechanism.
6. Define how files will be written directly to disk.
7. Define server failure behavior.
8. Present the proposed project structure.

Then implement the application incrementally.

Use TypeScript with strict type checking.

Separate the code into modules for:

* Signaling.
* Room management.
* WebRTC connection management.
* File chunking.
* Transfer scheduling.
* Disk writing.
* Resume management.
* Integrity verification.
* Security.
* UI state management.

Avoid monolithic components and unnecessary dependencies.

Document all important design decisions.

Do not use mock transfer functionality in the final implementation.

Do not mark a feature as implemented unless it actually works.

13. Definition of Done

The project is considered successful when:

* Two users can connect through a room code.
* Files can be transferred directly between computers.
* Files of 30–40 GB can be transferred without loading them into RAM.
* The receiver can choose a local destination folder.
* Progress and speed are displayed accurately.
* Temporary network failures do not automatically destroy transfer progress.
* The application can resume interrupted transfers when the necessary local state is available.
* Existing P2P transfers can survive temporary signaling-server outages.
* TURN fallback works when direct connections fail.
* File integrity is verified.
* No central cloud storage is required for normal transfers.
* The entire application can be deployed and hosted independently.

Final priority: Reliability over aesthetics, bounded memory usage over aggressive speed optimization, and recoverability over simply making the happy-path transfer work.