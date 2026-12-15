import unittest
from types import SimpleNamespace

import numpy as np

from mesh3d import capture, convergence, eye_ray, register, reconstruct, RayFilter, unit
from gaze_features import EYES


class MeshGeometry(unittest.TestCase):
    def test_known_pose_with_expression_outliers(self):
        rng = np.random.default_rng(3)
        model = rng.normal(size=(478, 3))
        a = np.deg2rad(32)
        rotation = np.array([[np.cos(a), 0, np.sin(a)], [0,1,0], [-np.sin(a),0,np.cos(a)]])
        xyz = 1.15 * model @ rotation.T + [2,3,4]
        xyz[:20] += [0, 2, 0]
        fitted, scale, residual = register(model, xyz, np.ones(478))
        np.testing.assert_allclose(fitted, rotation, atol=.001)
        self.assertAlmostEqual(scale, 1.15, places=3)
        self.assertLess(residual, .02)

    def test_fixed_head_and_downward_iris(self):
        xyz = np.zeros((478, 3))
        xyz[33,0], xyz[133,0] = -.1, .1
        template = xyz.copy()
        xyz[468:473,1] = -.046
        _, ray, used = eye_ray(xyz, template, np.eye(3), 1, EYES[0])
        np.testing.assert_allclose(ray, [0, -.5, np.sqrt(.75)], atol=1e-6)
        self.assertFalse(used)
        xyz[468:473,1] = -.2
        self.assertIsNone(eye_ray(xyz, template, np.eye(3), 1, EYES[0]))

    def test_parallel_divergent_and_intersecting_rays(self):
        a, b = np.array([-.3,0,0]), np.array([.3,0,0])
        u, v = unit(np.array([.1,0,1])), unit(np.array([-.1,0,1]))
        self.assertIsNone(convergence(a,b,u,u))
        self.assertIsNone(convergence(a,b,v,u))
        result = convergence(a,b,u,v)
        self.assertAlmostEqual(result["distance"], 3.015, places=3)
        self.assertEqual(result["miss"], 0)

    def test_short_track_and_missing_depth(self):
        points = [SimpleNamespace(x=.4, y=.6)]*478
        self.assertIsNone(capture(points,np.eye(4),100,200))
        obs = [{"_cloud":None}]
        self.assertEqual(reconstruct(obs, [[0]], {})["meshPairs"],0)
        self.assertNotIn("_cloud",obs[0])

    def test_filter_restarts_after_missing_interval(self):
        f=RayFilter()
        f.update(0,np.array([0.,0.,1.]),.003)
        ray=unit(np.array([0.,.05,1.]))
        self.assertLess(f.update(33,ray,.003)[1],ray[1])
        np.testing.assert_equal(f.update(166,ray,.003),ray)

    def test_reconstruction_preserves_raw_track_and_discards_private_clouds(self):
        rng = np.random.default_rng(4)
        xyz = rng.normal(0,.1,(478,3))
        for (a,b,_,_,i), x in zip(EYES,[-.3,.3]):
            xyz[a] = [x-.2,0,0]
            xyz[b] = [x+.2,0,0]
            xyz[i:i+5] = [x,0,0]
        matrix=np.eye(4)
        matrix[2,3]=-40
        observations=[]
        gaze=[]
        eye={"opening":.35,"status":"ok","center_error":0.}
        for i in range(35):
            observations.append({"timestamp_ms":40*i,"left":eye,"right":eye,
                                 "head":{"yaw_deg":0,"pitch_deg":0},
                                 "eyes":{"eyes_used":2},"_cloud":(xyz*100,matrix)})
            gaze.append([40*i,0,0])
        observations[5]["passes"]="head_conflict"
        gaze[6]=[240]
        scene={}
        counts=reconstruct(observations,gaze,scene)
        self.assertEqual(counts["meshHeads"],34)
        self.assertEqual(counts["meshPairs"],33)
        self.assertEqual(len(scene["template"]),478)
        self.assertTrue(all("_cloud" not in o for o in observations))
        self.assertNotIn("mesh",observations[5])
        self.assertNotIn("gaze",observations[6]["mesh"])
        self.assertEqual(gaze[6],[240])
        np.testing.assert_allclose(observations[7]["mesh"]["gaze"],[0,0],atol=.001)
