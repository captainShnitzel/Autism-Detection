import unittest

import cv2
import numpy as np

from angular_filter import AngularFilter, axes, observation
from calibrated import run_model
from camera_fit import camera_basis, estimate_camera, line_of_sight, sphere_ray
from eye_fit import EYES, CONTOURS, fit_eyes, lid_profiles, solve_pair
from mesh3d import unit


class FilterTests(unittest.TestCase):
    def test_analytic_derivative_matches_numeric(self):
        for n in (2,3):
            x = np.arange(2*n)*.3+.2
            z,h = observation(x,n)
            for i,step in enumerate(np.eye(len(x))*1e-6):
                np.testing.assert_allclose(h[:,i], (observation(x+step,n)[0]-z)/1e-6, atol=1e-6)

    def test_jitter_is_reduced_and_gap_and_jump_reset_the_state(self):
        f=AngularFilter()
        raw=np.array([axes(.02*(-1)**k, .01)[:,2] for k in range(20)])
        out=np.array([f.update(k*33,ray,2) for k,ray in enumerate(raw)])
        self.assertLess(out[5:,0].std(),raw[5:,0].std())
        self.assertGreaterEqual(np.linalg.eigvalsh(f.cov).min(),0)
        ray=axes(.50,0)[:,2]
        np.testing.assert_allclose(f.update(660,ray,2),ray)
        self.assertIsNone(f.speed)
        np.testing.assert_allclose(f.update(810,raw[0],2),raw[0])
        self.assertIsNone(f.speed)

    def test_head_roll_wrap(self):
        f=AngularFilter(head=True)
        for i,angle in enumerate([179,-179,-177]):
            a=np.deg2rad(angle)
            r=np.array([[np.cos(a),-np.sin(a),0],[np.sin(a),np.cos(a),0],[0,0,1]])
            p=f.head_pose(33*i,r,1.5)
            self.assertLess(p[0,0],-.99)
            np.testing.assert_allclose(p.T@p,np.eye(3),atol=1e-6)


class CameraTests(unittest.TestCase):
    def test_axis_and_ray_intersection(self):
        cam=estimate_camera(None,[],640,480)
        self.assertEqual(cam["method"],"centered prior")
        np.testing.assert_allclose(camera_basis(cam,[320,-240]),np.eye(3))
        center=np.array([.2,-.7,-10])
        expected=unit(np.array([.3,-.4,.8]))
        iris=center+expected*.5
        xy=-cam["f"]*iris[:2]/iris[2]+[320,-240]
        np.testing.assert_allclose(sphere_ray(center,line_of_sight(cam,xy),.5),expected,atol=1e-6)
        self.assertIsNone(sphere_ray(center,np.array([1,0,0]),.5))
        self.assertIsNone(sphere_ray(-center,np.array([0,0,-1]),.5))

    def test_known_intrinsics_from_multiview_landmarks(self):
        rng=np.random.default_rng(22)
        model=rng.uniform(-.5,.5,(478,3))
        k=np.array([[850.,0.,300.],[0.,850.,225.],[0.,0.,1.]])
        views=[]
        for _ in range(21):
            xy,_=cv2.projectPoints(model*[1,-1,-1],rng.uniform(-.6,.6,3),
                                   rng.uniform([-.3,-.3,4],[.3,.3,6]),k,None)
            views.append(xy[:,0])
        fit=estimate_camera(model,views,640,480)
        self.assertEqual(fit["method"],"multi-view")
        np.testing.assert_allclose([fit["f"],fit["cx"],fit["cy"]],[850,300,225],atol=1.)
        self.assertLess(fit["fittedPx"],fit["priorPx"])


class EyeTests(unittest.TestCase):
    def test_visible_area_and_curvature_do_not_move_the_iris(self):
        p=np.zeros((3,478,3))
        a,b,_,_,i=EYES[0]
        p[:,a,0],p[:,b,0]=-50,50
        p[:,i+1:i+5,:2]=np.array([[20,0],[0,20],[-20,0],[0,-20]])
        for sign,ids in zip([1,-1],CONTOURS[i]):
            x=np.linspace(-40,40,7)
            p[:,ids,0]=x
            p[:,ids,1]=sign*np.array([30,10,0])[:,None]*(1-(x/50)**2)
        profiles=lid_profiles(p,EYES[0])
        self.assertGreater(profiles[0]["visible"],.98)
        self.assertTrue(.5<profiles[1]["visible"]<.7)
        self.assertEqual(profiles[2]["visible"],0)
        self.assertGreater(profiles[0]["upperBend"],profiles[1]["upperBend"])
        self.assertLess(profiles[0]["lowerBend"],profiles[1]["lowerBend"])

    def test_constrained_fit_recovers_paired_eyes(self):
        rng=np.random.default_rng(8)
        observations=[]
        for side in [-1,1]:
            poses=np.array([axes(y,p) for y,p in rng.uniform(-.4,.4,(120,2))])
            directions=np.array([axes(y,p)[:,2] for y,p in rng.uniform(-.14,.14,(120,2))])
            rays=np.einsum("ijk,ik->ij",poses,directions)
            centers=poses@np.array([.015*side,.02,-.46])
            xy=centers[:,:2]+.46*rays[:,:2]
            conic=.24**2*(np.eye(2)-rays[:,:2,None]*rays[:,None,:2])
            conic[0]*=4
            observations.append((poses,xy,conic))
        fit=solve_pair(observations)
        self.assertIsNotNone(fit)
        np.testing.assert_allclose(fit[:,4],.24,atol=.01)
        np.testing.assert_allclose(fit[:,3],.46,atol=.06)
        np.testing.assert_allclose(fit[:,:3],[[-.015,.02,-.46],[.015,.02,-.46]],atol=.05)

    def test_no_model_without_calibration_support(self):
        self.assertIsNone(fit_eyes([]))
        o=[{"timestamp_ms":0}]
        counts=run_model(o,[[0]],{},[None],(640,480))
        self.assertEqual(counts["calibratedHeads"],0)
        self.assertNotIn("fitted",o[0])
