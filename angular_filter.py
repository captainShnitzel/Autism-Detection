"""Angular constant-velocity EKF with nonlinear unit-vector observations."""
import numpy as np


def axes(yaw, pitch):
    sy, cy = np.sin(yaw), np.cos(yaw)
    sp, cp = np.sin(pitch), np.cos(pitch)
    # Right, up, forward columns. Forward = [sin(yaw)cos(pitch), sin(pitch), ...].
    return np.array([[cy, -sy*sp, sy*cp], [0., cp, sp], [-sy, -cy*sp, cy*cp]])


def angles(ray):
    return np.array([np.arctan2(ray[0], ray[2]), np.arctan2(ray[1], np.hypot(ray[0], ray[2]))])


def observation(state, n):
    yaw, pitch = state[:2]
    basis = axes(yaw, pitch)
    h = np.zeros((3 if n == 2 else 5, 2*n))
    h[:3, 0] = basis[:, 0]*np.cos(pitch)
    h[:3, 1] = basis[:, 1]
    z = basis[:, 2]
    if n == 3:
        c, s = np.cos(state[2]), np.sin(state[2])
        h[3:, 2] = [-s, c]
        z = np.array([*z, c, s])
    return z, h


class AngularFilter:
    """State in radians and radians/sec. Reset across missing samples and fast jumps."""
    def __init__(self, head=False):
        self.n = 3 if head else 2
        self.last = None
        self.speed = None

    def reset(self):
        self.last = None
        self.speed = None

    def update(self, t, direction, sigma_deg, roll=None):
        n = self.n
        sigma = np.deg2rad(np.clip(sigma_deg, .5, 10))
        measured = angles(direction)
        if n == 3:
            measured = np.array([*measured, roll])
        value, _ = observation(measured, n)
        dt = 0 if self.last is None else (t-self.last)*.001
        self.last = t
        if not 0 < dt <= .10 or direction @ axes(*self.state[:2])[:, 2] < np.cos(np.deg2rad(14)):
            self.state = np.concatenate([measured, np.zeros(n)])
            self.cov = np.diag([sigma**2]*n + [1.0]*n)
            self.speed = None
        else:
            accel = np.deg2rad(480 if n == 3 else 1250)
            trans = np.eye(2*n)
            trans[:n, n:] = np.eye(n)*dt
            drive = np.vstack([np.eye(n)*.5*dt**2, np.eye(n)*dt])
            pred = trans @ self.state
            p = trans @ self.cov @ trans.T + accel**2*(drive @ drive.T)
            z, h = observation(pred, n)
            noise = np.eye(len(value))*sigma**2
            gain = np.linalg.solve(h @ p @ h.T + noise, h @ p).T
            self.state = pred + gain @ (value - z)
            # Joseph form preserves positive semidefiniteness with variable noise.
            j = np.eye(2*n) - gain @ h
            self.cov = j @ p @ j.T + gain @ noise @ gain.T
            self.speed = float(np.rad2deg(np.linalg.norm(self.state[n:n+2])))
        self.sigma = float(np.rad2deg(np.sqrt(max(0., self.cov[0,0]+self.cov[1,1]))))
        return axes(*self.state[:2])[:, 2]

    def head_pose(self, t, pose, sigma_deg):
        yaw, pitch = angles(pose[:, 2])
        relative = axes(yaw,pitch).T @ pose
        roll = np.arctan2(relative[1,0], relative[0,0])
        self.update(t, pose[:, 2], sigma_deg, roll)
        c, s = np.cos(self.state[2]), np.sin(self.state[2])
        return axes(*self.state[:2]) @ np.array([[c,-s,0.], [s,c,0.], [0.,0.,1.]])
